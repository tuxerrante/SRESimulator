import { logLine } from "../lib/log-line";
import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { getMetricsStore, getSessionStore } from "../lib/storage";
import { getScenarioRateLimitKey, gameplayTelemetryRateLimit } from "../lib/rate-limit";
import { matchesSharedSecret } from "../lib/shared-secret";
import { getSessionIdleTimeoutMs } from "../lib/session-limits";
import { captureBackendRouteError } from "../lib/telemetry/capture";
import { logGameplayEvent, type GameplayLogEntry } from "../lib/telemetry/game-log";
import {
  validateTelemetryCommands,
  type GameplayLifecycleState,
} from "../../../shared/types/gameplay";
import {
  STORED_PLATFORM_IDS,
  isStoredPlatformId,
  type PlatformId,
  type StoredPlatformId,
} from "../../../shared/types/platform";
import {
  computeScore,
  scoreToGrade,
  validateScoringEvents,
  type TelemetryFieldError,
} from "../../../shared/types/scoring";

export const gameplayRouter = Router();

const GAMEPLAY_ADMIN_TOKEN_HEADER = "x-gameplay-admin-token";
const GAMEPLAY_ADMIN_VARY_HEADERS = "Authorization, X-Gameplay-Admin-Token";
const GAMEPLAY_ADMIN_AUTH_KEY = "auth";
const GAMEPLAY_ADMIN_ANON_KEY = "anon";
const MAX_METADATA_KEYS = 20;
const MAX_METADATA_JSON_LENGTH = 2000;
const DANGEROUS_METADATA_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const VALID_LIFECYCLE_STATES: GameplayLifecycleState[] = [
  "started",
  "completed",
  "abandoned",
];

interface GameplayEventBody {
  sessionToken?: string;
  platform?: PlatformId;
  lifecycleState?: GameplayLifecycleState;
  nickname?: unknown;
  commandCount?: unknown;
  commandsExecuted?: unknown;
  scoringEvents?: unknown;
  chatMessageCount?: unknown;
  durationMs?: unknown;
  metadata?: unknown;
}

// Read-only views accept the retired id too, so its saved rows stay listable.
function parsePlatformQuery(value: unknown): StoredPlatformId | null {
  return isStoredPlatformId(value) ? value : null;
}

function sanitizeString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

function sanitizeNumber(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.max(0, Math.round(parsed));
}

function rejectInvalidField(res: Response, error: TelemetryFieldError): void {
  res.status(400).json({
    error: error.message,
    code: error.code === "too_many" ? "too_many" : "invalid_request",
    fields: [error],
  });
}

function sanitizeMetadata(value: unknown): Record<string, unknown> {
  const createMetadataObject = (): Record<string, unknown> =>
    Object.create(null) as Record<string, unknown>;

  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return createMetadataObject();
  }

  const entries = Object.entries(value as Record<string, unknown>).slice(0, MAX_METADATA_KEYS);
  const sanitized = createMetadataObject();

  for (const [key, entryValue] of entries) {
    if (DANGEROUS_METADATA_KEYS.has(key)) continue;
    sanitized[key] = entryValue;
  }

  if (JSON.stringify(sanitized).length > MAX_METADATA_JSON_LENGTH) {
    const truncated = createMetadataObject();
    truncated.truncated = true;
    return truncated;
  }

  return sanitized;
}

function hasGameplayAdminAccess(req: Request): boolean {
  const expectedToken = process.env.GAMEPLAY_ADMIN_TOKEN?.trim();
  if (!expectedToken) {
    return false;
  }

  const authorization = req.get("authorization")?.trim();
  if (authorization) {
    const [scheme, token, ...rest] = authorization.split(/\s+/);
    if (scheme?.toLowerCase() === "bearer" && token && rest.length === 0) {
      return matchesSharedSecret(token, expectedToken);
    }
  }

  return matchesSharedSecret(req.get(GAMEPLAY_ADMIN_TOKEN_HEADER), expectedToken);
}

function applyAdminResponseHardening(res: Response): void {
  res.set("Cache-Control", "no-store, private");
  res.set("Vary", GAMEPLAY_ADMIN_VARY_HEADERS);
}

function hasPreparedGameplayAdminAccess(res: Response): boolean {
  const value = res.locals.gameplayAdminAuthorized;
  return value === true;
}

function prepareGameplayAdminRequest(req: Request, res: Response, next: () => void): void {
  applyAdminResponseHardening(res);
  res.locals.gameplayAdminAuthorized = hasGameplayAdminAccess(req);
  next();
}

const gameplayAdminRateLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: () => {
    const parsed = Number.parseInt(process.env.GAMEPLAY_ADMIN_RATE_LIMIT_MAX ?? "15", 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 15;
  },
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    error: "Too many gameplay admin requests. Please retry in a moment.",
  },
  keyGenerator: async (req, res) => {
    const bucket = hasPreparedGameplayAdminAccess(res)
      ? GAMEPLAY_ADMIN_AUTH_KEY
      : GAMEPLAY_ADMIN_ANON_KEY;
    return `${bucket}:${getScenarioRateLimitKey(req)}`;
  },
});

gameplayRouter.post("/", gameplayTelemetryRateLimit, async (req: Request, res: Response) => {
  try {
    const body: GameplayEventBody = req.body;

    if (!body.sessionToken || typeof body.sessionToken !== "string") {
      res.status(400).json({ error: "Session token is required" });
      return;
    }

    if (
      !body.lifecycleState ||
      !VALID_LIFECYCLE_STATES.includes(body.lifecycleState)
    ) {
      res.status(400).json({
        error: "Invalid lifecycle state. Must be started, completed, or abandoned.",
      });
      return;
    }

    // Omitted means none yet; anything else, null included, must pass as a
    // whole. The leaderboard replays the event list, so a cut or emptied
    // list would cost the player points they earned, and lifecycle dedup
    // would then refuse the corrected retry.
    const scoring = validateScoringEvents(
      body.scoringEvents === undefined ? [] : body.scoringEvents,
    );
    if (!scoring.ok) {
      rejectInvalidField(res, scoring.error);
      return;
    }
    const commands = validateTelemetryCommands(
      body.commandsExecuted === undefined ? [] : body.commandsExecuted,
    );
    if (!commands.ok) {
      rejectInvalidField(res, commands.error);
      return;
    }

    // Read past the idle timeout (the hard TTL still applies) so an idle
    // session can still have its recorded completion acknowledged below: the
    // score screen waits for that ack before it submits, and scoring is
    // allowed until the hard TTL. Anything new on an idle session is refused.
    const session = await getSessionStore().get(body.sessionToken, { includeIdle: true });
    if (!session) {
      res.status(403).json({ error: "Invalid session token" });
      return;
    }
    const idle = Date.now() - session.lastActivityAt > getSessionIdleTimeoutMs();
    if (idle && body.lifecycleState !== "completed") {
      res.status(403).json({ error: "Invalid session token" });
      return;
    }
    if (session.identityKind === "github" && !session.githubLogin?.trim()) {
      res.status(409).json({ error: "GitHub session identity is incomplete" });
      return;
    }
    if (body.platform !== undefined && body.platform !== session.platform) {
      res.status(409).json({ error: "Session telemetry mismatch" });
      return;
    }

    const metadata = sanitizeMetadata(body.metadata);
    const logEvent = (extra: Partial<GameplayLogEntry>) => {
      const durationMs = sanitizeNumber(body.durationMs);
      logGameplayEvent({
        lifecycleState: body.lifecycleState!,
        platform: session.platform,
        difficulty: session.difficulty,
        trafficSource: session.trafficSource,
        chatMessages: sanitizeNumber(body.chatMessageCount),
        commands: sanitizeNumber(body.commandCount),
        failedReplies: sanitizeNumber(metadata.failedReplies),
        leftUnanswered: metadata.leftUnanswered === true,
        minutes: durationMs === undefined ? undefined : Math.round(durationMs / 60_000),
        ...extra,
      });
    };

    if (await getMetricsStore().hasLifecycleEvent(body.sessionToken, body.lifecycleState)) {
      // The table keeps the first event only, and a reload already sends one.
      // The log keeps the later ones, or a player lost after a reload is missed.
      if (body.lifecycleState === "abandoned") logEvent({ repeat: true });
      res.status(202).json({ ok: true, deduped: true });
      return;
    }
    if (idle) {
      // A completion first reported after the session went idle is new
      // telemetry on an expired session, not an acknowledgement.
      res.status(403).json({ error: "Invalid session token" });
      return;
    }

    const completed = body.lifecycleState === "completed";
    // Derived from the events, never taken from the client.
    const scoreTotal = completed ? computeScore(scoring.events).total : undefined;

    await getMetricsStore().recordGameplay({
      sessionToken: body.sessionToken,
      platform: session.platform,
      trafficSource: session.trafficSource,
      nickname: session.identityKind === "github"
        ? sanitizeString(session.githubLogin, 39)
        : sanitizeString(body.nickname, 20),
      difficulty: session.difficulty,
      scenarioTitle: session.scenarioTitle,
      lifecycleState: body.lifecycleState,
      commandCount: sanitizeNumber(body.commandCount),
      commandsExecuted: commands.commands,
      scoringEvents: scoring.events,
      chatMessageCount: sanitizeNumber(body.chatMessageCount),
      durationMs: sanitizeNumber(body.durationMs),
      scoreTotal,
      grade: scoreTotal === undefined ? undefined : scoreToGrade(scoreTotal),
      completed,
      metadata,
    });
    logEvent(scoreTotal === undefined ? {} : { grade: scoreToGrade(scoreTotal) });

    res.status(202).json({ ok: true });
  } catch (error) {
    captureBackendRouteError(req, error);
    const errorName = error instanceof Error ? error.name : "UnknownError";
    logLine("error", "Failed to record gameplay event", { errorName });
    res.status(500).json({ error: "Failed to record gameplay event" });
  }
});

gameplayRouter.get(
  "/admin",
  prepareGameplayAdminRequest,
  gameplayAdminRateLimit,
  async (req: Request, res: Response) => {
  try {
    if (!hasPreparedGameplayAdminAccess(res)) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const platformQuery = req.query.platform;
    const platform =
      platformQuery === undefined ? undefined : parsePlatformQuery(platformQuery);
    if (platformQuery !== undefined && platform === null) {
      res.status(400).json({
        error: `Invalid platform. Must be ${STORED_PLATFORM_IDS.join(", ")}.`,
      });
      return;
    }

    const analytics = await getMetricsStore().getGameplayAnalytics(
      platform ? { platform } : undefined,
    );
    res.json(analytics);
  } catch (error) {
    captureBackendRouteError(req, error);
    const errorName = error instanceof Error ? error.name : "UnknownError";
    logLine("error", "Failed to read gameplay analytics", { errorName });
    res.status(500).json({ error: "Failed to read gameplay analytics" });
  }
},
);
