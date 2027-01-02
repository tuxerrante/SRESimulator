import { Router, type Request, type Response } from "express";
import { getAiReadiness } from "../lib/ai-config";
import { generateAiText } from "../lib/ai-runtime";
import { getTokenMetrics } from "../lib/token-logger";
import {
  AI_BUDGET_UNAVAILABLE_RETRY_AFTER_SECONDS,
  chargeAiBudget,
  describeAiDailyBudgetReset,
  getAiBudgetSnapshot,
} from "../lib/ai-budget";
import { aiBudgetReadRateLimit, aiLiveProbeRateLimit } from "../lib/rate-limit";
import { getTerminalAccuracy } from "../lib/terminal-accuracy";
import type { TerminalAccuracyResponse } from "../../../shared/types/terminal-accuracy";

export const aiRouter = Router();

function isProductionRuntime(): boolean {
  return (process.env.NODE_ENV ?? "").trim().toLowerCase() === "production";
}

function isLiveProbeRequest(req: Request): boolean {
  return req.query.live === "true";
}

/**
 * Rate-limit the probe at the point it is about to reach a provider.
 *
 * As route middleware this ran ahead of the handler's own branches, and a
 * predicate could only ever restate them: the handler answers from
 * `getAiReadiness()` alone for an unready runtime, for mock mode and for a
 * probe without `?live=true`, and refuses an unauthorized production caller
 * 403 -- four paths that reach no provider and charge nothing, all of which
 * were spending the bucket. Two consequences, both wrong: five unauthorized
 * probes exhausted the deployment-wide cap and the next *authorized* operator
 * probe was refused 429, and a mock-mode deployment rationed a config echo.
 *
 * Running it here instead means the guard covers exactly the requests it
 * claims to, without a predicate that has to be kept in step with four
 * branches -- the drift this comment used to promise was impossible.
 *
 * Resolves `false` when the limiter refused, which is also when it has already
 * written its own 429 and will never call `next`. An unexpected store error
 * rejects, which Express 5 forwards to the error handler exactly as `next(err)`
 * did from the middleware position.
 */
function runLiveProbeFloodGuard(req: Request, res: Response): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const onRefused = () => resolve(false);
    res.once("finish", onRefused);
    aiLiveProbeRateLimit(req, res, (error?: unknown) => {
      res.removeListener("finish", onRefused);
      if (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      resolve(true);
    });
  });
}

aiRouter.get("/readiness", (_req: Request, res: Response) => {
  const readiness = getAiReadiness();
  const statusCode = readiness.ready ? 200 : 503;
  res.status(statusCode).json(readiness);
});

aiRouter.get("/probe", async (req: Request, res: Response) => {
  const readiness = getAiReadiness();
  const liveProbe = isLiveProbeRequest(req);

  if (!readiness.ready) {
    res.status(503).json({
      ok: false,
      mode: readiness.mockMode ? "mock" : "live",
      reason: "AI runtime configuration is invalid",
      details: readiness.reasons,
    });
    return;
  }

  if (!liveProbe || readiness.mockMode) {
    res.json({
      ok: true,
      mode: readiness.mockMode ? "mock" : "live",
      provider: readiness.provider,
      model: readiness.model,
      message:
        readiness.mockMode
          ? "Mock mode enabled; skipping live AI probe."
          : "Configuration is valid. Set ?live=true to run a live model probe.",
    });
    return;
  }

  if (isProductionRuntime()) {
    const expectedToken = process.env.AI_LIVE_PROBE_TOKEN?.trim() ?? "";
    const receivedToken = req.header("x-ai-probe-token")?.trim() ?? "";
    if (!expectedToken || receivedToken !== expectedToken) {
      res.status(403).json({
        ok: false,
        mode: "live",
        reason: "Live probe is disabled or unauthorized in production",
      });
      return;
    }
  }

  // The live probe is the fourth way into a provider and the only one the
  // budget did not cover: it calls generateAiText directly rather than through
  // a gameplay route, so every probe spent a request against the shared
  // account without moving `global:ai:*`. The banner would then keep telling
  // players the day was intact while it drained, and the limiter would refuse
  // them late -- which is the failure the account-wide cap exists to prevent.
  //
  // Guarded and charged here rather than at the top of the handler: the
  // branches above answer from configuration alone (invalid readiness, mock
  // mode, a non-live probe, an unauthorized production caller) and reach no
  // provider, so rationing or charging them would spend the players' day --
  // and the operator's own probe allowance -- on requests that never left the
  // process. Same rule the gameplay routes follow via `willCallProvider`.
  //
  // The flood guard runs first of the two: it is what stops a loop reaching
  // the charge at all, and a request it refuses must not spend a slot.
  if (!(await runLiveProbeFloodGuard(req, res))) {
    return;
  }

  const budget = await chargeAiBudget(res);
  if (budget === "answered") {
    return;
  }
  if (budget !== "ok") {
    // A live call with the day spent comes back as the provider's own 429
    // anyway: the same answer, one slot poorer.
    //
    // Which refusal, though, is not the same question. Failing closed on an
    // unreachable window store is no spent day, and answering that
    // with "the day is spent, come back tomorrow" is a wrong answer to the
    // operator most likely to be reading it: nothing was observed and nothing
    // was spent, and the outage may be over by the time they act on it.
    //
    // Either way the refusal has to say when to come back. The probe keeps its
    // own `{ ok, mode, reason, code }` envelope -- its success and 503 answers
    // use it and a monitor parses it -- so it cannot reuse the shared
    // `{ error, ... }` body, but the retry fields are the same event described
    // once: `describeAiDailyBudgetReset` and
    // `AI_BUDGET_UNAVAILABLE_RETRY_AFTER_SECONDS` are read from `ai-budget` so
    // this endpoint cannot disagree with the middleware about it. The
    // `x-sresim-ai-budget` header is already set by `chargeAiBudget`.
    if (budget === "unavailable") {
      res.setHeader(
        "Retry-After",
        String(AI_BUDGET_UNAVAILABLE_RETRY_AFTER_SECONDS),
      );
      res.status(503).json({
        ok: false,
        mode: "live",
        reason:
          "The shared AI budget cannot be checked right now; the live probe was not sent",
        code: "ai_budget_unavailable",
        retryAfterSeconds: AI_BUDGET_UNAVAILABLE_RETRY_AFTER_SECONDS,
        degraded: false,
      });
      return;
    }
    const reset = describeAiDailyBudgetReset();
    res.setHeader("Retry-After", String(reset.retryAfterSeconds));
    res.status(429).json({
      ok: false,
      mode: "live",
      reason:
        "The shared AI budget for today is spent; the live probe was not sent",
      code: "ai_budget_exhausted",
      scope: reset.scope,
      retryAfterSeconds: reset.retryAfterSeconds,
      resetAt: reset.resetAt,
      degraded: false,
    });
    return;
  }

  try {
    const start = Date.now();
    const preview = await generateAiText({
      maxTokens: 256,
      system:
        "You are a health probe assistant. Reply with exactly one word: pong.",
      messages: [{ role: "user", content: "ping" }],
      route: "probe",
      _reasoningEffortOverride: "low",
    });

    const latencyMs = Date.now() - start;

    res.json({
      ok: true,
      mode: "live",
      provider: readiness.provider,
      model: readiness.model,
      latencyMs,
      preview: preview.slice(0, 80),
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unknown probe error";
    res.status(503).json({
      ok: false,
      mode: "live",
      reason: "Live AI probe failed",
      details: [message],
    });
  }
});

aiRouter.get("/token-metrics", (_req: Request, res: Response) => {
  if (isProductionRuntime()) {
    const expectedToken = process.env.AI_LIVE_PROBE_TOKEN?.trim() ?? "";
    const receivedToken = _req.header("x-ai-probe-token")?.trim() ?? "";
    if (!expectedToken || receivedToken !== expectedToken) {
      res.status(403).json({ error: "Unauthorized" });
      return;
    }
  }
  res.json(getTokenMetrics());
});

/**
 * Public, unauthenticated and secret-free: the home page banner reads it to
 * explain why new games may not start. Rate-limited because /api/ai/* is not,
 * and this one is read by every visitor.
 *
 * Its own limiter, not `aiRateLimit`: behind the Next.js proxy every anonymous
 * visitor resolves to the same identity, so a per-player cap of 15 a minute
 * would hide the banner from the sixteenth visitor -- see
 * `aiBudgetReadRateLimit`.
 */
aiRouter.get("/budget", aiBudgetReadRateLimit, async (_req: Request, res: Response) => {
  res.json(await getAiBudgetSnapshot());
});

/** Public: the tutorial tells new players how often the Terminal is wrong. */
aiRouter.get("/terminal-accuracy", (_req: Request, res: Response) => {
  res.json({ accuracy: getTerminalAccuracy() } satisfies TerminalAccuracyResponse);
});
