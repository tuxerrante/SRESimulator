import { errorIdentity, infraErrorFields, logLine, singleLine, stackFrames } from "../lib/log-line";
import { Router, type Request, type Response } from "express";
import { loadKnowledgeBase } from "../lib/knowledge";
import {
  getAnonymousTrialStore,
  getMetricsStore,
  getPlayerStore,
  getSessionStore,
} from "../lib/storage";
import { getAiReadiness, shouldDegradeOnQuotaExhausted } from "../lib/ai-config";
import { chargeAiBudget, markAiBudgetDegraded, reserveOptionalAiRequest } from "../lib/ai-budget";
import { generateMockScenario } from "../lib/mock-ai";
import {
  generateAiText,
  AiQuotaExhaustedError,
  AiThrottledError,
  warmupAiModel,
} from "../lib/ai-runtime";
import {
  getCatalogScenario,
  isCatalogScenarioSource,
  ScenarioCatalogError,
} from "../lib/scenario-catalog";
import { getRuntimePlatformProfile } from "../lib/platform-profiles";
import { toPlayerScenario } from "../lib/player-scenario";
import {
  buildScenarioGenerationPrompt,
  parseRecentTitles,
  pickScenarioVariation,
} from "../lib/prompts/scenario-generator";
import { utcNow } from "../lib/sim-clock";
import { verifyTurnstileToken } from "../lib/turnstile";
import {
  getPlatformContentViolation,
  getVersionRangeViolation,
  isPlatformContextForPlatform,
} from "../lib/scenario-validation";
import {
  readAnonymousProofFromCookieHeader,
  readViewerFromCookieHeader,
} from "../lib/viewer-auth";
import { buildAnonymousClaimKeys } from "../lib/anonymous-claim";
import { evaluateScenarioAccess } from "../lib/scenario-access";
import { matchesSharedSecret } from "../lib/shared-secret";
import { captureBackendRouteError } from "../lib/telemetry/capture";
import { isSentryEnabled } from "../lib/telemetry/sentry";
import { parsePositiveIntEnv } from "../lib/env";
import { getAiViewerKey } from "../lib/rate-limit";
import { withAbortTimeout } from "../lib/timeout";
import {
  createRequestDeadline,
  RequestDeadlineExceededError,
  waitAtMost,
} from "../lib/request-deadline";
import { verifySignedClientIp } from "../../../shared/auth/client-ip";
import { PLATFORM_VERSION_WINDOWS } from "../../../shared/platform-versions";
import type { Difficulty, Scenario } from "../../../shared/types/game";
import {
  DEFAULT_PLATFORM_ID,
  PLATFORM_IDS,
  type PlatformId,
} from "../../../shared/types/platform";
import type { TrafficSource } from "../../../shared/types/leaderboard";

export const scenarioRouter = Router();
const VALID_DIFFICULTIES: Difficulty[] = ["easy", "medium", "hard"];
const ANONYMOUS_TRIAL_TTL_MS = 24 * 60 * 60 * 1000;

interface ScenarioRequestBody {
  platform?: PlatformId;
  difficulty: Difficulty;
  turnstileToken?: string;
  /** Titles of the player's last scenarios; see parseRecentTitles. */
  recentTitles?: unknown;
}

const INCIDENT_SEVERITIES = ["Sev1", "Sev2", "Sev3", "Sev4"] as const;
const ALERT_SEVERITIES = ["critical", "warning", "info"] as const;
const UPGRADE_STATUSES = ["completed", "failed", "in_progress"] as const;
const MAX_RECENT_EVENTS = 50;
const MAX_ALERTS = 20;
const MAX_UPGRADE_HISTORY = 20;
const ISO_8601_UTC_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const TIMESTAMP_GRACE_MS = 5 * 60 * 1000;
/** How long after the first alert, or before now without one, a generated ticket is reported. */
const TICKET_DELAY_MS = 10 * 60 * 1000;
const DEFAULT_SCENARIO_TIMEOUT_MS = 16000;
// A scenario takes some 700-1000 tokens; a cut one is not valid JSON.
const MAX_SCENARIO_TOKENS = 1536;
// Generation rarely takes less, so a second attempt with less time is wasted.
const MIN_SCENARIO_RETRY_MS = 8000;
// Chat and command answers stay at temperature 0; a generated scenario needs
// sampling, or the same prompt returns the same incident every time.
const SCENARIO_GENERATION_TEMPERATURE = 0.9;
// End-to-end application deadline for POST /api/scenario. It must respond
// before the 30s Envoy Gateway timeout, leaving serialization headroom.
const DEFAULT_SCENARIO_REQUEST_BUDGET_MS = 24000;
// Larger budgets would silently break the guarantee that the application
// answers before the 30s Envoy Gateway timeout, so they are clamped.
const MAX_SCENARIO_REQUEST_BUDGET_MS = 24000;
// Share of the budget held back, on top of the cleanup reserve, so session
// persistence and the catalog fallback can always finish. The two reserves
// leave some 17 s of the default budget for the work before generation and
// DEFAULT_SCENARIO_TIMEOUT_MS.
const SESSION_COMPLETION_RESERVE_RATIO = 0.16;
// Share of the budget below which AI generation is not worth starting.
const MIN_GENERATION_BUDGET_RATIO = 0.08;
// Held back inside the deadline so failure cleanup cannot push the response
// past the total budget.
const CLEANUP_RESERVE_RATIO = 0.12;

class InvalidScenarioPayloadError extends Error {
  readonly clientMessage = "Scenario generation returned an invalid payload.";

  constructor(message: string) {
    super(message);
    this.name = "InvalidScenarioPayloadError";
  }
}

class ScenarioGenerationTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Scenario generation timed out after ${timeoutMs}ms`);
    this.name = "ScenarioGenerationTimeoutError";
  }
}

class ClientDisconnectedError extends Error {
  constructor() {
    super("Client disconnected before the scenario response was sent");
    this.name = "ClientDisconnectedError";
  }
}

function getScenarioTimeoutMs(): number {
  return parsePositiveIntEnv(process.env.AI_SCENARIO_TIMEOUT_MS, DEFAULT_SCENARIO_TIMEOUT_MS);
}

function getScenarioRequestBudgetMs(): number {
  const configured = parsePositiveIntEnv(
    process.env.SCENARIO_REQUEST_BUDGET_MS,
    DEFAULT_SCENARIO_REQUEST_BUDGET_MS,
  );
  const clamped = Math.min(MAX_SCENARIO_REQUEST_BUDGET_MS, configured);
  if (clamped !== configured) {
    console.warn(
      `[scenario] SCENARIO_REQUEST_BUDGET_MS=${configured} exceeds the safe maximum ` +
        `${MAX_SCENARIO_REQUEST_BUDGET_MS}ms for the 30s gateway timeout; using ${clamped}`,
    );
  }
  return clamped;
}

async function releaseClaimKeysSafely(
  claimKeys: string[],
  reason: string,
  waitMs: number,
): Promise<void> {
  if (claimKeys.length === 0) {
    return;
  }
  const released = await waitAtMost(
    getAnonymousTrialStore()
      .releaseClaimKeys(claimKeys)
      .catch((error: unknown) => {
        logLine("warn", `[scenario] anonymous claim release failed (${reason})`, infraErrorFields(error));
      }),
    Math.max(0, waitMs),
  );
  if (!released) {
    console.warn(
      `[scenario] anonymous claim release still pending after ${waitMs}ms (${reason})`,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parsePlatform(value: unknown): PlatformId | null {
  if (typeof value !== "string") {
    return null;
  }
  return PLATFORM_IDS.includes(value as PlatformId)
    ? (value as PlatformId)
    : null;
}

function assertNonEmptyString(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new InvalidScenarioPayloadError(`AI scenario field ${field} must be a non-empty string`);
  }
}

function assertEnum<T extends readonly string[]>(
  value: unknown,
  allowed: T,
  field: string,
): asserts value is T[number] {
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new InvalidScenarioPayloadError(
      `AI scenario field ${field} must be one of: ${allowed.join(", ")}`,
    );
  }
}

function assertIsoTimestamp(value: unknown, field: string): Date {
  assertNonEmptyString(value, field);
  if (!ISO_8601_UTC_TIMESTAMP_PATTERN.test(value)) {
    throw new InvalidScenarioPayloadError(`AI scenario field ${field} must be an ISO 8601 timestamp`);
  }

  const normalized = value.includes(".")
    ? value.replace(/\.(\d{1,3})Z$/, (_, ms: string) => `.${ms.padEnd(3, "0")}Z`)
    : value.replace(/Z$/, ".000Z");
  const parsed = new Date(normalized);
  if (
    !Number.isFinite(parsed.getTime()) ||
    parsed.toISOString() !== normalized
  ) {
    throw new InvalidScenarioPayloadError(`AI scenario field ${field} must be an ISO 8601 timestamp`);
  }

  return parsed;
}

function assertStringArray(
  value: unknown,
  field: string,
  maxItems: number,
): asserts value is string[] {
  if (!Array.isArray(value)) {
    throw new InvalidScenarioPayloadError(`AI scenario field ${field} must be an array`);
  }
  if (value.length > maxItems) {
    throw new InvalidScenarioPayloadError(
      `AI scenario field ${field} must contain at most ${maxItems} items`,
    );
  }
  for (const [index, entry] of value.entries()) {
    assertNonEmptyString(entry, `${field}[${index}]`);
  }
}

/** Checks a generated payload and dates its ticket after the first alert. */
function validateScenarioPayload(
  payload: unknown,
  platform: PlatformId,
  difficulty: Difficulty,
): Scenario {
  if (!isRecord(payload)) {
    throw new InvalidScenarioPayloadError("AI scenario payload must be a JSON object");
  }

  assertNonEmptyString(payload.id, "id");
  if (payload.platform !== platform) {
    throw new InvalidScenarioPayloadError(`AI scenario platform must be ${platform}`);
  }
  assertNonEmptyString(payload.title, "title");
  assertNonEmptyString(payload.description, "description");
  if (payload.difficulty !== difficulty) {
    throw new InvalidScenarioPayloadError(`AI scenario difficulty must be ${difficulty}`);
  }

  const incidentTicket = payload.incidentTicket;
  const clusterContext = payload.clusterContext;
  if (!isRecord(incidentTicket) || !isRecord(clusterContext)) {
    throw new InvalidScenarioPayloadError(
      "AI scenario payload must include incidentTicket and clusterContext objects",
    );
  }

  assertNonEmptyString(incidentTicket.id, "incidentTicket.id");
  assertEnum(incidentTicket.severity, INCIDENT_SEVERITIES, "incidentTicket.severity");
  assertNonEmptyString(incidentTicket.title, "incidentTicket.title");
  assertNonEmptyString(incidentTicket.description, "incidentTicket.description");
  assertNonEmptyString(incidentTicket.customerImpact, "incidentTicket.customerImpact");
  assertIsoTimestamp(incidentTicket.reportedTime, "incidentTicket.reportedTime");
  assertNonEmptyString(incidentTicket.clusterName, "incidentTicket.clusterName");
  assertNonEmptyString(incidentTicket.region, "incidentTicket.region");
  const now = Date.now();

  assertNonEmptyString(clusterContext.name, "clusterContext.name");
  assertNonEmptyString(clusterContext.version, "clusterContext.version");
  assertNonEmptyString(clusterContext.region, "clusterContext.region");
  if (incidentTicket.clusterName !== clusterContext.name) {
    throw new InvalidScenarioPayloadError(
      "AI scenario fields incidentTicket.clusterName and clusterContext.name must match",
    );
  }
  if (
    incidentTicket.region.trim().toLowerCase() !==
    clusterContext.region.trim().toLowerCase()
  ) {
    throw new InvalidScenarioPayloadError(
      "AI scenario fields incidentTicket.region and clusterContext.region must match",
    );
  }
  if (
    typeof clusterContext.nodeCount !== "number" ||
    !Number.isFinite(clusterContext.nodeCount) ||
    !Number.isInteger(clusterContext.nodeCount) ||
    clusterContext.nodeCount < 1
  ) {
    throw new InvalidScenarioPayloadError(
      "AI scenario field clusterContext.nodeCount must be a positive integer",
    );
  }
  assertNonEmptyString(clusterContext.status, "clusterContext.status");
  assertStringArray(clusterContext.recentEvents, "clusterContext.recentEvents", MAX_RECENT_EVENTS);

  if (!Array.isArray(clusterContext.alerts)) {
    throw new InvalidScenarioPayloadError("AI scenario field clusterContext.alerts must be an array");
  }
  if (clusterContext.alerts.length > MAX_ALERTS) {
    throw new InvalidScenarioPayloadError(
      `AI scenario field clusterContext.alerts must contain at most ${MAX_ALERTS} items`,
    );
  }
  let firstAlertMs = Infinity;
  for (const [index, alert] of clusterContext.alerts.entries()) {
    if (!isRecord(alert)) {
      throw new InvalidScenarioPayloadError(
        `AI scenario field clusterContext.alerts[${index}] must be an object`,
      );
    }
    assertNonEmptyString(alert.name, `clusterContext.alerts[${index}].name`);
    assertEnum(alert.severity, ALERT_SEVERITIES, `clusterContext.alerts[${index}].severity`);
    assertNonEmptyString(alert.message, `clusterContext.alerts[${index}].message`);
    const firingTime = assertIsoTimestamp(alert.firingTime, `clusterContext.alerts[${index}].firingTime`);
    const firingAgeMs = now - firingTime.getTime();
    if (
      firingAgeMs < -TIMESTAMP_GRACE_MS ||
      firingAgeMs > SEVEN_DAYS_MS + TIMESTAMP_GRACE_MS
    ) {
      throw new InvalidScenarioPayloadError(
        `AI scenario field clusterContext.alerts[${index}].firingTime must be within the past 7 days (allowing ${TIMESTAMP_GRACE_MS / (60 * 1000)} minutes of clock skew)`,
      );
    }
    firstAlertMs = Math.min(firstAlertMs, firingTime.getTime());
  }

  // Models misjudge the offset between the two times and often date the ticket
  // in the future or days away from the incident, so their value is not used.
  const reportedMs = clusterContext.alerts.length > 0
    ? Math.min(firstAlertMs + TICKET_DELAY_MS, now)
    : now - TICKET_DELAY_MS;
  incidentTicket.reportedTime = new Date(reportedMs).toISOString();

  if (!Array.isArray(clusterContext.upgradeHistory)) {
    throw new InvalidScenarioPayloadError(
      "AI scenario field clusterContext.upgradeHistory must be an array",
    );
  }
  if (clusterContext.upgradeHistory.length > MAX_UPGRADE_HISTORY) {
    throw new InvalidScenarioPayloadError(
      `AI scenario field clusterContext.upgradeHistory must contain at most ${MAX_UPGRADE_HISTORY} items`,
    );
  }
  for (const [index, upgrade] of clusterContext.upgradeHistory.entries()) {
    if (!isRecord(upgrade)) {
      throw new InvalidScenarioPayloadError(
        `AI scenario field clusterContext.upgradeHistory[${index}] must be an object`,
      );
    }
    assertNonEmptyString(upgrade.from, `clusterContext.upgradeHistory[${index}].from`);
    assertNonEmptyString(upgrade.to, `clusterContext.upgradeHistory[${index}].to`);
    assertEnum(
      upgrade.status,
      UPGRADE_STATUSES,
      `clusterContext.upgradeHistory[${index}].status`,
    );
    const upgradeTimestamp = assertIsoTimestamp(
      upgrade.timestamp,
      `clusterContext.upgradeHistory[${index}].timestamp`,
    );
    if (upgradeTimestamp.getTime() > now) {
      throw new InvalidScenarioPayloadError(
        `AI scenario field clusterContext.upgradeHistory[${index}].timestamp must not be in the future`,
      );
    }
  }

  if (
    payload.platformContext !== undefined &&
    !isPlatformContextForPlatform(payload.platformContext, platform)
  ) {
    throw new InvalidScenarioPayloadError(
      `AI scenario field platformContext contains keys that are invalid for ${platform}`,
    );
  }
  const contentViolation = getPlatformContentViolation(payload, platform);
  if (contentViolation) {
    throw new InvalidScenarioPayloadError(
      `AI scenario payload contains ${contentViolation} content that is invalid for ${platform}`,
    );
  }
  const versionViolation = getVersionRangeViolation(
    clusterContext as unknown as Scenario["clusterContext"],
    PLATFORM_VERSION_WINDOWS[platform],
  );
  if (versionViolation) {
    throw new InvalidScenarioPayloadError(
      `AI scenario field ${versionViolation}, the supported ${platform} window`,
    );
  }

  return payload as unknown as Scenario;
}

function parseGeneratedScenario(
  responseText: string,
  platform: PlatformId,
  difficulty: Difficulty,
): Scenario {
  // Strip markdown code fences if present
  const text = responseText.replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/i, "").trim();
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    const invalid: Error & { cause?: unknown } = new InvalidScenarioPayloadError(
      "AI scenario response was not valid JSON",
    );
    invalid.cause = error;
    throw invalid;
  }
  return validateScenarioPayload(payload, platform, difficulty);
}

/** Log fields for a rejected payload: the field and the rule it broke, not the scenario text. */
function rejectionReason(error: unknown): { reason: string } | undefined {
  return error instanceof InvalidScenarioPayloadError ? { reason: singleLine(error.message) } : undefined;
}

function getTrafficSource(req: Request): TrafficSource {
  const requestedSource = req.get("x-traffic-source")?.trim().toLowerCase();
  if (requestedSource !== "automated") {
    return "player";
  }

  const expectedToken = process.env.AUTOMATED_TRAFFIC_TOKEN?.trim();
  const providedToken = req.get("x-traffic-source-token");
  if (!matchesSharedSecret(providedToken, expectedToken)) {
    return "player";
  }

  return "automated";
}

function getClientIp(req: Request, secret: string | undefined): string | undefined {
  const forwardedIp = req.get("x-sresim-client-ip")?.trim();
  const forwardedSignature = req.get("x-sresim-client-ip-signature")?.trim();

  if (
    secret &&
    forwardedIp &&
    forwardedSignature &&
    verifySignedClientIp(forwardedIp, forwardedSignature, secret)
  ) {
    return forwardedIp;
  }

  return undefined;
}

function getDecisionStatus(
  code: "github_required" | "anonymous_verification_required" | "anonymous_daily_limit_reached"
): number {
  if (code === "anonymous_daily_limit_reached") {
    return 429;
  }
  if (code === "anonymous_verification_required") {
    return 400;
  }
  return 403;
}

async function recordStartedTelemetry(
  sessionToken: string,
  platform: PlatformId,
  difficulty: Difficulty,
  scenarioTitle: string,
  trafficSource: TrafficSource,
  source = "scenario",
): Promise<void> {
  try {
    await getMetricsStore().recordGameplay({
      sessionToken,
      platform,
      trafficSource,
      difficulty,
      scenarioTitle,
      lifecycleState: "started",
      completed: false,
      metadata: { source },
    });
  } catch (error) {
    // The title is scenario text and the token a credential: neither is
    // logged, only what says which kind of game failed to record and why.
    logLine("warn", "Failed to record scenario gameplay telemetry", {
      platform,
      difficulty,
      ...infraErrorFields(error),
    });
  }
}

scenarioRouter.post("/", async (req: Request, res: Response) => {
  let reservedClaimKeys: string[] = [];
  let claimReservationCommitted = false;
  const deadline = createRequestDeadline(getScenarioRequestBudgetMs());
  const cleanupReserveMs = Math.round(deadline.totalMs * CLEANUP_RESERVE_RATIO);
  const sessionCompletionReserveMs =
    Math.round(deadline.totalMs * SESSION_COMPLETION_RESERVE_RATIO) + cleanupReserveMs;
  const minGenerationBudgetMs = Math.round(deadline.totalMs * MIN_GENERATION_BUDGET_RATIO);
  const preGenerationReserveMs = sessionCompletionReserveMs + minGenerationBudgetMs;
  const disconnect = new AbortController();
  // `res` close fires when the response finished or the peer went away first;
  // `req` close also fires on a normal fully-received body, so it cannot be
  // used to detect a disconnect.
  res.on("close", () => {
    if (!res.writableFinished) {
      disconnect.abort(new ClientDisconnectedError());
    }
  });
  try {
    const body: ScenarioRequestBody = req.body;
    const { difficulty, turnstileToken } = body;
    const platform =
      body.platform === undefined
        ? DEFAULT_PLATFORM_ID
        : parsePlatform(body.platform);

    if (!VALID_DIFFICULTIES.includes(difficulty)) {
      res.status(400).json({
        error: "Invalid difficulty. Must be easy, medium, or hard.",
      });
      return;
    }
    if (!platform) {
      res.status(400).json({
        error: `Invalid platform. Must be ${PLATFORM_IDS.join(", ")}.`,
      });
      return;
    }

    const authSecret = process.env.AUTH_SESSION_SECRET;
    const viewer = authSecret
      ? readViewerFromCookieHeader(req.headers.cookie, authSecret)
      : null;
    const antiAbuseSecret = process.env.ANTI_ABUSE_HMAC_SECRET;
    const clientIp = getClientIp(req, antiAbuseSecret);
    const userAgent = req.get("user-agent") ?? "unknown";
    if (
      !viewer &&
      difficulty === "easy" &&
      process.env.REQUIRE_ANONYMOUS_CLIENT_IP === "true" &&
      !clientIp
    ) {
      res.status(503).json({
        error: "Anonymous anti-abuse client identity is unavailable.",
        code: "anonymous_client_identity_unavailable",
      });
      return;
    }
    const anonymousProof =
      !viewer && antiAbuseSecret
        ? readAnonymousProofFromCookieHeader(req.headers.cookie, antiAbuseSecret, userAgent)
        : null;
    const anonymousClaimKeys =
      !viewer && anonymousProof && antiAbuseSecret
        ? buildAnonymousClaimKeys(
            {
              fingerprintHash: anonymousProof.fingerprintHash,
              ip: clientIp,
              userAgent,
            },
            antiAbuseSecret
          )
        : [];
    const [hasActiveAnonymousClaim, hasValidTurnstileToken] = await deadline.waitWithin(
      "identity-verification",
      Promise.all([
        anonymousClaimKeys.length > 0
          ? Promise.all(
              anonymousClaimKeys.map((claimKey) =>
                getAnonymousTrialStore().hasActiveClaim(claimKey)
              )
            ).then((results) => results.some(Boolean))
          : Promise.resolve(false),
        viewer ? Promise.resolve(true) : verifyTurnstileToken(turnstileToken, clientIp),
      ]),
      { reserveMs: preGenerationReserveMs, abortSignal: disconnect.signal },
    );

    const accessDecision = evaluateScenarioAccess({
      difficulty,
      viewer,
      hasValidTurnstileToken,
      hasAnonymousProof: Boolean(anonymousProof),
      hasActiveAnonymousClaim,
    });

    if (!viewer && difficulty === "easy" && !antiAbuseSecret) {
      res.status(503).json({ error: "Anonymous anti-abuse policy is not configured" });
      return;
    }

    if (!accessDecision.allowed) {
      res.status(getDecisionStatus(accessDecision.code)).json({
        error: accessDecision.message,
        code: accessDecision.code,
      });
      return;
    }

    if (viewer) {
      await deadline.waitWithin(
        "github-viewer-upsert",
        getPlayerStore().upsertGithubViewer(viewer),
        { reserveMs: preGenerationReserveMs, abortSignal: disconnect.signal },
      );
    }

    const reserveAnonymousClaimKeys = async (): Promise<string[]> => {
      if (accessDecision.sessionIdentityKind !== "anonymous") {
        return [];
      }

      const now = Date.now();
      const reservation = getAnonymousTrialStore().reserveClaimKeys(anonymousClaimKeys, {
        claimKey: anonymousClaimKeys[0] ?? "anonymous",
        createdAt: now,
        expiresAt: now + ANONYMOUS_TRIAL_TTL_MS,
      });
      const reserved = await deadline.waitWithin("anonymous-claim-reservation", reservation, {
        reserveMs: sessionCompletionReserveMs,
        abortSignal: disconnect.signal,
        onLateSettle: (lateReserved) => {
          if (lateReserved) {
            void releaseClaimKeysSafely(
              anonymousClaimKeys,
              "late-reservation",
              cleanupReserveMs,
            );
          }
        },
      });
      if (!reserved) {
        res.status(429).json({
          error: "Anonymous Easy mode is limited to one run per day.",
          code: "anonymous_daily_limit_reached",
        });
        throw new Error("anonymous_claim_conflict");
      }

      return anonymousClaimKeys;
    };

    const createSessionForScenario = async (
      scenario: Scenario,
      source = "scenario",
    ): Promise<{
      sessionToken: string;
      identityKind: "github" | "anonymous";
    }> => {
      const trafficSource = getTrafficSource(req);
      const sessionCreation = getSessionStore().create({
        platform,
        difficulty,
        scenarioId: scenario.id,
        scenarioTitle: scenario.title,
        scenarioPayload: JSON.stringify(scenario),
        trafficSource,
        identityKind: accessDecision.sessionIdentityKind,
        githubUserId: viewer?.githubUserId ?? null,
        githubLogin: viewer?.githubLogin ?? null,
        anonymousClaimKey: reservedClaimKeys[0] ?? null,
        persistentScoreEligible: accessDecision.sessionIdentityKind === "github",
      });
      const sessionToken = await deadline.waitWithin("session-create", sessionCreation, {
        reserveMs: cleanupReserveMs,
        abortSignal: disconnect.signal,
        onLateSettle: (lateToken, error) => {
          // The outer catch already released the claim synchronously when the
          // deadline was reported, so releasing again here could delete a claim
          // that a newer request has since reserved. Only log the orphan.
          if (lateToken) {
            logLine(
              "warn",
              "[scenario] session persisted after the deadline; token was never delivered",
              { sessionCreated: true },
            );
          } else if (error) {
            logLine("warn", "[scenario] late session persistence failed", infraErrorFields(error));
          }
        },
      });
      claimReservationCommitted = true;
      void recordStartedTelemetry(
        sessionToken,
        platform,
        difficulty,
        scenario.title,
        trafficSource,
        source,
      );

      return {
        sessionToken,
        identityKind: accessDecision.sessionIdentityKind,
      };
    };

    const respondWithCatalogFallback = async (
      degradedReason:
        | "timeout"
        | "throttled"
        | "quota_exhausted"
        | "invalid_payload",
      error: unknown,
    ): Promise<void> => {
      captureBackendRouteError(req, error);
      logLine(
        "warn",
        `[scenario] ${degradedReason}; returning catalog fallback for ${platform}/${difficulty}`,
        rejectionReason(error),
      );
      const fallbackScenario = await deadline.waitWithin(
        "catalog-fallback-read",
        getCatalogScenario({
          platform,
          difficulty,
        }),
        // Leave persistence and cleanup budget so the fallback can still
        // return a session.
        {
          reserveMs:
            cleanupReserveMs +
            Math.round((sessionCompletionReserveMs - cleanupReserveMs) / 2),
          abortSignal: disconnect.signal,
        },
      );
      const fallbackSession = await createSessionForScenario(
        fallbackScenario,
        `scenario-catalog-${degradedReason}`,
      );
      res.json({
        scenario: toPlayerScenario(fallbackScenario),
        sessionToken: fallbackSession.sessionToken,
        identityKind: fallbackSession.identityKind,
        mode: "degraded",
        degradedReason,
      });
    };

    if (isCatalogScenarioSource()) {
      reservedClaimKeys = await reserveAnonymousClaimKeys();

      if (!getAiReadiness().mockMode) {
        warmupAiModel("chat");
        warmupAiModel("command");
      }

      const catalogScenario = await deadline.waitWithin(
        "catalog-scenario-read",
        getCatalogScenario({ platform, difficulty }),
        { reserveMs: sessionCompletionReserveMs, abortSignal: disconnect.signal },
      );
      const session = await createSessionForScenario(catalogScenario, "scenario-catalog");
      res.json({
        scenario: toPlayerScenario(catalogScenario),
        sessionToken: session.sessionToken,
        identityKind: session.identityKind,
      });
      return;
    }

    const readiness = getAiReadiness();
    if (readiness.mockMode) {
      reservedClaimKeys = await reserveAnonymousClaimKeys();
      const scenario = generateMockScenario(difficulty, platform);
      const session = await createSessionForScenario(scenario);
      res.json({
        scenario: toPlayerScenario(scenario),
        sessionToken: session.sessionToken,
        identityKind: session.identityKind,
      });
      return;
    }
    if (!readiness.ready) {
      res.status(503).json({
        error: "AI runtime configuration is invalid",
        details: readiness.reasons,
      });
      return;
    }

    reservedClaimKeys = await reserveAnonymousClaimKeys();

    const knowledgeBase = await deadline.waitWithin(
      "knowledge-base-load",
      loadKnowledgeBase(platform),
      { reserveMs: preGenerationReserveMs, abortSignal: disconnect.signal },
    );
    const profile = getRuntimePlatformProfile(platform);

    // Extract only scenario-relevant context from the knowledge base
    const scenarioContext = knowledgeBase
      .split("\n")
      .filter((line) => {
        const l = line.trim().toLowerCase();
        return (
          l.startsWith("#") ||
          l.startsWith("- ") ||
          l.includes("alert") ||
          l.includes("scenario") ||
          l.includes("symptom") ||
          l.includes("error") ||
          l.includes("failure") ||
          l.includes("cluster") ||
          l.includes("node") ||
          l.includes("pod") ||
          l.includes("version") ||
          l === ""
        );
      })
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      // Keep scenario generation fast by limiting prompt context size.
      .slice(0, 6000);

    const currentDate = utcNow();

    let responseText: string;
    const generationBudgetMs = deadline.budgetFor(
      getScenarioTimeoutMs(),
      sessionCompletionReserveMs,
    );
    if (generationBudgetMs < minGenerationBudgetMs) {
      await respondWithCatalogFallback(
        "timeout",
        new RequestDeadlineExceededError("ai-scenario-generation", deadline.totalMs),
      );
      return;
    }

    // Charged at the provider boundary: every `return` between here and the
    // generation call answers without reaching a provider, so a charge placed
    // earlier is spent on a request that never leaves the process. This sat
    // ahead of the knowledge-base read for one round, so that a slow
    // filesystem eating the deadline could not relabel a spent budget as a
    // timeout -- but that trade was the wrong way round. The mislabel costs a
    // `degradedReason` on a response that is a catalog scenario either way;
    // the early charge costs a real slot out of an account capped at 50
    // requests a day, on exactly the requests that are already going badly.
    //
    // It is also past the `SCENARIO_SOURCE=catalog` return above, so a
    // deployment serving curated scenarios charges nothing -- the predicate
    // this used to need is now a property of where the call sits.
    // An anonymous run is charged to the claim key its session will carry, so
    // generation and the run's turns share one bucket that a fresh cookie or
    // proof cannot reset.
    const viewerKey = getAiViewerKey(
      req,
      reservedClaimKeys[0]
        ? { identityKind: "anonymous", githubUserId: null, anonymousClaimKey: reservedClaimKeys[0] }
        : null,
    );
    const budget = await chargeAiBudget(res, { viewerKey });
    if (budget === "answered") {
      // The refusal is already written, so the outer catch -- the only thing
      // that releases the reservation -- never runs. Without this an anonymous
      // caller refused on the minute window, or by a fail-closed store, spends
      // their one daily trial on a request that created no session and is then
      // blocked from the retry the 429 just told them to make.
      await releaseClaimKeysSafely(
        reservedClaimKeys,
        "ai-budget-refused",
        cleanupReserveMs,
      );
      reservedClaimKeys = [];
      return;
    }
    if (budget === "exhausted") {
      // The answer below is a catalog scenario, not a model one, on both
      // labels: the header stops describing the budget and starts describing
      // the response.
      markAiBudgetDegraded(res);
      await respondWithCatalogFallback(
        shouldDegradeOnQuotaExhausted() ? "quota_exhausted" : "throttled",
        new AiQuotaExhaustedError(
          "daily",
          "The shared AI request budget for today is spent.",
        ),
      );
      return;
    }
    const requestScenarioText = (budgetMs: number): Promise<string> =>
      withAbortTimeout(
        (signal) =>
          generateAiText({
            maxTokens: MAX_SCENARIO_TOKENS,
            route: "scenario",
            temperature: SCENARIO_GENERATION_TEMPERATURE,
            budgetViewerKey: viewerKey,
            signal,
            system: buildScenarioGenerationPrompt({
              platform,
              difficulty,
              currentDate,
              scenarioContext,
              variation: pickScenarioVariation(platform, difficulty),
              recentTitles: parseRecentTitles(body.recentTitles),
            }),
            messages: [
              {
                role: "user",
                content: `Generate a ${difficulty} difficulty ${profile.label} incident scenario.`,
              },
            ],
          }),
        budgetMs,
        (timeoutMs) => new ScenarioGenerationTimeoutError(timeoutMs),
        { abortSignal: disconnect.signal },
      );
    try {
      responseText = await requestScenarioText(generationBudgetMs);
    } catch (error) {
      if (
        error instanceof ScenarioGenerationTimeoutError ||
        error instanceof AiThrottledError
      ) {
        // A spent budget already degraded here, because AiQuotaExhaustedError
        // is an AiThrottledError. Naming it separately is what lets the player
        // be told the difference between "retry in a moment" and "simulated
        // until the budget resets".
        const degradedReason =
          error instanceof ScenarioGenerationTimeoutError
            ? "timeout"
            : error instanceof AiQuotaExhaustedError &&
                shouldDegradeOnQuotaExhausted()
              ? "quota_exhausted"
              : "throttled";
        await respondWithCatalogFallback(degradedReason, error);
        return;
      }
      throw error;
    }

    let scenario: Scenario;
    try {
      scenario = parseGeneratedScenario(responseText, platform, difficulty);
    } catch (error) {
      // The model answered in time with something unusable, so another sample
      // is likely to pass. It is optional: without the time or the budget for
      // it, or when it fails too, the player gets the catalog scenario.
      let retried: Scenario | null = null;
      const retryBudgetMs = () => deadline.budgetFor(getScenarioTimeoutMs(), sessionCompletionReserveMs);
      if (
        retryBudgetMs() >= MIN_SCENARIO_RETRY_MS &&
        (await reserveOptionalAiRequest({ viewerKey }))
      ) {
        logLine("warn", `[scenario] invalid_payload; generating again for ${platform}/${difficulty}`, rejectionReason(error));
        try {
          retried = parseGeneratedScenario(await requestScenarioText(retryBudgetMs()), platform, difficulty);
        } catch (retryError) {
          if (disconnect.signal.aborted) throw retryError;
          logLine("warn", "[scenario] second generation failed", {
            ...errorIdentity(retryError),
            ...rejectionReason(retryError),
          });
        }
      }
      if (!retried) {
        await respondWithCatalogFallback("invalid_payload", error);
        return;
      }
      scenario = retried;
    }

    const session = await createSessionForScenario(scenario);

    res.json({
      scenario: toPlayerScenario(scenario),
      sessionToken: session.sessionToken,
      identityKind: session.identityKind,
    });
  } catch (error) {
    if (reservedClaimKeys.length > 0 && !claimReservationCommitted) {
      await releaseClaimKeysSafely(reservedClaimKeys, "request-failure", cleanupReserveMs);
    }
    if (error instanceof Error && error.message === "anonymous_claim_conflict") {
      return;
    }
    if (disconnect.signal.aborted || error instanceof ClientDisconnectedError) {
      logLine("warn", "[scenario] client disconnected before the response was sent", {
        elapsedMs: deadline.elapsedMs(),
      });
      return;
    }
    if (error instanceof RequestDeadlineExceededError) {
      captureBackendRouteError(req, error);
      logLine("warn", "[scenario] request deadline exceeded", {
        stage: error.stage,
        totalMs: error.totalMs,
        elapsedMs: deadline.elapsedMs(),
        stages: deadline.timings(),
      });
      // Verification and persistence exhaustion is retryable, so it must not be
      // reported as a gateway timeout.
      res.setHeader("Retry-After", "5");
      res.status(503).json({
        error: "Scenario creation could not finish safely in time. Please retry.",
        code: "scenario_request_deadline_exceeded",
      });
      return;
    }
    if (error instanceof AiThrottledError) {
      res.status(429).json({ error: error.message });
      return;
    }
    if (error instanceof ScenarioGenerationTimeoutError) {
      res.status(504).json({ error: "Scenario generation timed out. Please retry." });
      return;
    }
    if (error instanceof InvalidScenarioPayloadError) {
      logLine("warn", "Invalid AI scenario payload", { message: error.message });
      res.status(502).json({ error: error.clientMessage });
      return;
    }
    if (error instanceof ScenarioCatalogError) {
      logLine("warn", "Scenario catalog error", { message: error.message });
      res.status(error.status).json({ error: error.clientMessage });
      return;
    }
    // The error can be an AI provider's, whose message quotes the response
    // body and with it the player's input, so its message is never logged:
    // Sentry gets a sanitized copy. Name and stage timings carry no user or AI
    // content and are always logged; where Sentry cannot report (CI, local
    // runs, a box without a DSN) the stack frames are added, without the
    // message line.
    logLine("error", "[scenario] unexpected scenario creation failure", {
      ...errorIdentity(error),
      stages: deadline.timings(),
      ...(isSentryEnabled() ? {} : { stack: stackFrames(error) }),
    });
    captureBackendRouteError(req, error);
    res.status(500).json({ error: "Scenario generation failed" });
  }
});
