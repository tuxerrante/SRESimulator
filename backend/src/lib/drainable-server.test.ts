import { Agent, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { createDrainableServer, type DrainableServer } from "./drainable-server";

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  reusedSocket: boolean;
}

// One keep-alive socket at most, so the second request either reuses the
// first one's connection or proves it was closed.
function get(port: number, path: string, agent: Agent): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, agent }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body,
          reusedSocket: req.reusedSocket,
        });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

// The header sequence of the SSE branches in routes/chat.ts, plus the other
// ways a route can write the Connection header.
function sseApp(): express.Express {
  const app = express();
  app.get("/sse", (_req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ text: "hi" })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  app.get("/write-head-array", (_req, res) => {
    res.writeHead(200, ["Connection", "keep-alive", "Content-Type", "text/plain"]);
    res.end("ok");
  });
  app.get("/write-head-object", (_req, res) => {
    res.writeHead(200, { Connection: "keep-alive", "Content-Type": "text/plain" });
    res.end("ok");
  });
  app.get("/append", (_req, res) => {
    res.appendHeader("Connection", "keep-alive");
    res.send("ok");
  });
  app.get("/remove", (_req, res) => {
    res.removeHeader("Connection");
    res.send("ok");
  });
  app.get("/plain", (_req, res) => {
    res.json({ ok: true });
  });
  return app;
}

describe("createDrainableServer", () => {
  let drainable: DrainableServer | undefined;
  let agent: Agent | undefined;

  afterEach(async () => {
    agent?.destroy();
    if (drainable) {
      const { server } = drainable;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    drainable = undefined;
    agent = undefined;
  });

  async function start(): Promise<number> {
    drainable = createDrainableServer(sseApp());
    const { server } = drainable;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    agent = new Agent({ keepAlive: true, maxSockets: 1 });
    return (server.address() as AddressInfo).port;
  }

  it("keeps connections alive until draining starts", async () => {
    const port = await start();
    const first = await get(port, "/sse", agent!);
    const second = await get(port, "/plain", agent!);

    expect(first.headers.connection).toBe("keep-alive");
    expect(second.reusedSocket).toBe(true);
  });

  it.each(["/sse", "/write-head-array", "/write-head-object", "/append", "/remove", "/plain"])(
    "closes the connection after %s once draining, whatever the route sets",
    async (path) => {
      const port = await start();
      drainable!.startDraining();

      const first = await get(port, path, agent!);
      const second = await get(port, "/plain", agent!);

      expect(first.status).toBe(200);
      expect(first.headers.connection).toBe("close");
      expect(second.reusedSocket).toBe(false);
    },
  );

  it("still serves the SSE body while draining", async () => {
    const port = await start();
    drainable!.startDraining();

    const reply = await get(port, "/sse", agent!);

    expect(reply.headers["content-type"]).toBe("text/event-stream");
    expect(reply.body).toBe('data: {"text":"hi"}\n\ndata: [DONE]\n\n');
  });
});
