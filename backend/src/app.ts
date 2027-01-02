import express from "express";
import cors from "cors";
import * as Sentry from "@sentry/node";
import { chatRouter } from "./routes/chat";
import { commandRouter } from "./routes/command";
import { scenarioRouter } from "./routes/scenario";
import { scoresRouter } from "./routes/scores";
import { gameplayRouter } from "./routes/gameplay";
import { healthRouter } from "./routes/health";
import { aiRouter } from "./routes/ai";
import { guideRouter } from "./routes/guide";
import { statusRouter } from "./routes/status";
import {
  applyHttpHardening,
  finalErrorHandler,
  jsonBodyParserErrorHandler,
  jsonRouteParsers,
} from "./lib/http-hardening";
import { aiRateLimit } from "./lib/rate-limit";
import { isSentryEnabled } from "./lib/telemetry/sentry";

export function shouldTrustProxyHeaders(): boolean {
  return process.env.TRUST_PROXY_HEADERS === "true";
}

function assertProxyTrustConfiguration(): void {
  if (
    shouldTrustProxyHeaders() &&
    !process.env.ANTI_ABUSE_HMAC_SECRET?.trim()
  ) {
    throw new Error(
      "TRUST_PROXY_HEADERS=true requires ANTI_ABUSE_HMAC_SECRET for signed client IP verification",
    );
  }
}

export function createApp(): express.Express {
  assertProxyTrustConfiguration();
  const app = express();

  // Match the frontend proxy model: forwarded headers are only trusted when explicitly enabled.
  app.set("trust proxy", shouldTrustProxyHeaders());

  applyHttpHardening(app);
  app.use(cors({
    origin: process.env.CORS_ORIGIN || "http://localhost:3000",
  }));

  // The shared AI budget is *not* mounted here. It is charged inside each
  // route, immediately before the provider call -- see `chargeAiBudget`.
  // Middleware runs before the handler validates anything, so mounting it
  // here charged the shared day for requests that never reach a provider: an
  // expired session token, a malformed payload, a scenario mismatch, mock
  // mode, a catalog-sourced scenario, an unready runtime. On an un-credited
  // account that is 50 requests a day one caller can drain without OpenRouter
  // seeing one of them, ending every real player's game.
  app.use("/api/chat", jsonRouteParsers.chat, aiRateLimit, chatRouter);
  app.use("/api/command", jsonRouteParsers.command, aiRateLimit, commandRouter);
  app.use("/api/scenario", jsonRouteParsers.scenario, aiRateLimit, scenarioRouter);
  app.use("/api/scores", jsonRouteParsers.scores, scoresRouter);
  app.use("/api/gameplay", jsonRouteParsers.gameplay, gameplayRouter);
  app.use("/api/ai", aiRouter);
  app.use("/api/guide", guideRouter);
  app.use("/api/status", statusRouter);
  app.use("/", healthRouter);
  app.use(jsonBodyParserErrorHandler);

  if (isSentryEnabled()) {
    Sentry.setupExpressErrorHandler(app);
  }
  app.use(finalErrorHandler);

  return app;
}
