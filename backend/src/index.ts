import { logLine, infraErrorFields, stackFrames } from "./lib/log-line";
import "./instrument";
import { getAiReadiness } from "./lib/ai-config";
import { initStorage, shutdownStorage, getStorageBackend } from "./lib/storage";
import { assertCatalogCoverage, isCatalogScenarioSource } from "./lib/scenario-catalog";
import { createApp } from "./app";
import { createDrainableServer } from "./lib/drainable-server";

async function main() {
  const aiReadiness = getAiReadiness();

  if (aiReadiness.strictStartup && !aiReadiness.ready) {
    throw new Error(
      `Backend startup blocked: ${aiReadiness.reasons.join("; ")}`
    );
  }

  await initStorage();
  console.log(`[startup] storage backend: ${getStorageBackend()}`);

  if (isCatalogScenarioSource()) {
    await assertCatalogCoverage();
    console.log("[startup] scenario catalog coverage verified");
  }

  const app = createApp();
  const PORT = parseInt(process.env.PORT || "8080", 10);

  // See createDrainableServer: after SIGTERM every response closes its
  // connection, so the frontend's pooled connections to this pod end with the
  // response they carry rather than being destroyed under a request.
  const { server, startDraining } = createDrainableServer(app);
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Backend listening on port ${PORT}`);
  });

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (signal === "SIGTERM") {
      startDraining();
      // Long enough for every pooled socket to carry one more request and be
      // closed by its response, or to pass its idle timeout and be dropped by
      // the client; closing then destroys no socket a request is on its way to.
      // The server still accepts requests until then, so the chart's
      // backend.termination.shutdownSeconds budgets this delay plus a full
      // chat request.
      const drainMs = server.keepAliveTimeout + 1_000;
      console.log(`[shutdown] closing keep-alive connections for ${drainMs} ms...`);
      await new Promise((resolve) => setTimeout(resolve, drainMs));
    }
    console.log("[shutdown] closing server...");
    await new Promise<void>((resolve, reject) => {
      server.close((err?: Error) => {
        if (err) {
          logLine("error", "[shutdown] error while closing server", infraErrorFields(err));
          return reject(err);
        }
        resolve();
      });
    });
    await shutdownStorage();
    process.exit(0);
  };

  const onSignal = (signal: NodeJS.Signals) => {
    shutdown(signal).catch((err) => {
      logLine("error", "[shutdown] fatal error", { ...infraErrorFields(err), stack: stackFrames(err) });
      process.exit(1);
    });
  };

  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
}

main().catch((err) => {
  logLine("error", "Fatal startup error", { ...infraErrorFields(err), stack: stackFrames(err) });
  process.exit(1);
});
