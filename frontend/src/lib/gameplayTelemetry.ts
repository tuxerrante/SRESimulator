import type { InvestigationPhase } from "@shared/types/chat";
import type { GameStatus, PlayerScenario } from "@shared/types/game";
import {
  boundTelemetryCommands,
  validateTelemetryCommands,
  type GameplayLifecycleState,
  type GameplayTelemetryEvent,
} from "@shared/types/gameplay";
import {
  scoreToGrade,
  validateScoringEvents,
  type Score,
  type ScoringEvent,
} from "@shared/types/scoring";
import type { TerminalEntry } from "@shared/types/terminal";

export interface GameplayTelemetryStateSnapshot {
  status: GameStatus;
  nickname: string | null;
  sessionToken: string | null;
  scenario: PlayerScenario | null;
  startTime: number | null;
  currentPhase: InvestigationPhase;
  phaseHistory: InvestigationPhase[];
  checkedDashboard: boolean;
  terminalEntries: TerminalEntry[];
  commandCount: number;
  messages: Array<{ role: "user" | "assistant"; content: string; failed?: boolean }>;
  isStreaming: boolean;
  failedReplies: number;
  lastReplyFailure: string | null;
  score: Score;
  scoringEvents: ScoringEvent[];
}

const COMPLETION_SENT_KEY_PREFIX = "gameplay-telemetry-completed:";
const COMPLETION_ACKED_KEY_PREFIX = "gameplay-telemetry-completed-ack:";

export { scoreToGrade };

interface SendGameplayTelemetryOptions {
  preferBeacon?: boolean;
}

interface CompletionTelemetryOptions {
  requirePersistenceAck?: boolean;
}

/**
 * Whether the mentor still owes the player an answer. A limit that refused the
 * message, or a message too long to send, is not the mentor's failure.
 */
function isUnanswered(state: GameplayTelemetryStateSnapshot): boolean {
  if (state.isStreaming) return true;
  return (
    state.messages.at(-1)?.failed === true &&
    state.lastReplyFailure !== "rate_limited" &&
    state.lastReplyFailure !== "too_large"
  );
}

export function buildGameplayTelemetryPayload(
  state: GameplayTelemetryStateSnapshot,
  lifecycleState: GameplayLifecycleState,
  now: number = Date.now(),
): GameplayTelemetryEvent {
  if (!state.sessionToken) {
    throw new Error("Cannot build gameplay telemetry without a session token");
  }
  if (!state.scenario) {
    throw new Error("Cannot build gameplay telemetry without an active scenario");
  }

  const durationMs = state.startTime != null ? Math.max(0, now - state.startTime) : undefined;

  const payload: GameplayTelemetryEvent = {
    sessionToken: state.sessionToken,
    platform: state.scenario.platform,
    lifecycleState,
    nickname: state.nickname ?? undefined,
    commandCount: state.commandCount,
    commandsExecuted: boundTelemetryCommands(state.terminalEntries.map((entry) => entry.command)),
    scoringEvents: state.scoringEvents,
    chatMessageCount: state.messages.filter((message) => message.role === "user").length,
    durationMs,
    metadata: {
      currentPhase: state.currentPhase,
      phaseHistory: state.phaseHistory,
      checkedDashboard: state.checkedDashboard,
      scenarioId: state.scenario.id,
      scenarioTitle: state.scenario.title,
      failedReplies: state.failedReplies,
      lastReplyFailure: state.lastReplyFailure,
      leftUnanswered: lifecycleState === "abandoned" && isUnanswered(state),
    },
  };

  return payload;
}

export function shouldSendAbandonmentEvent(
  state: GameplayTelemetryStateSnapshot,
): boolean {
  return state.status === "playing" && !!state.sessionToken && !!state.scenario;
}

export function hasCompletionTelemetryBeenSent(sessionToken: string): boolean {
  try {
    return globalThis.sessionStorage?.getItem(`${COMPLETION_SENT_KEY_PREFIX}${sessionToken}`) === "1";
  } catch {
    return false;
  }
}

export function markCompletionTelemetrySent(sessionToken: string): void {
  try {
    globalThis.sessionStorage?.setItem(`${COMPLETION_SENT_KEY_PREFIX}${sessionToken}`, "1");
  } catch {
    // Ignore storage restrictions; duplicate protection is best-effort.
  }
}

function hasCompletionTelemetryPersistenceAck(sessionToken: string): boolean {
  try {
    return globalThis.sessionStorage?.getItem(`${COMPLETION_ACKED_KEY_PREFIX}${sessionToken}`) === "1";
  } catch {
    return false;
  }
}

function markCompletionTelemetryPersistenceAck(sessionToken: string): void {
  try {
    globalThis.sessionStorage?.setItem(`${COMPLETION_ACKED_KEY_PREFIX}${sessionToken}`, "1");
  } catch {
    // Ignore storage restrictions; duplicate protection is best-effort.
  }
}

export function clearCompletionTelemetrySent(sessionToken: string): void {
  try {
    globalThis.sessionStorage?.removeItem(`${COMPLETION_SENT_KEY_PREFIX}${sessionToken}`);
    globalThis.sessionStorage?.removeItem(`${COMPLETION_ACKED_KEY_PREFIX}${sessionToken}`);
  } catch {
    // Ignore storage restrictions; duplicate protection is best-effort.
  }
}

export async function sendCompletionTelemetryIfNeeded(
  state: GameplayTelemetryStateSnapshot,
  options: CompletionTelemetryOptions = {},
): Promise<boolean> {
  const sessionToken = state.sessionToken;
  const requirePersistenceAck = options.requirePersistenceAck === true;
  if (!sessionToken) {
    return false;
  }
  if (requirePersistenceAck && hasCompletionTelemetryPersistenceAck(sessionToken)) {
    return true;
  }
  if (!requirePersistenceAck && hasCompletionTelemetryBeenSent(sessionToken)) {
    return true;
  }

  const delivered = await sendGameplayTelemetryEvent(
    buildGameplayTelemetryPayload(state, "completed"),
    { preferBeacon: !requirePersistenceAck },
  );
  if (delivered) {
    markCompletionTelemetrySent(sessionToken);
    if (requirePersistenceAck) {
      markCompletionTelemetryPersistenceAck(sessionToken);
    }
  }

  return delivered;
}

export async function sendGameplayTelemetryEvent(
  payload: GameplayTelemetryEvent,
  options: SendGameplayTelemetryOptions = {},
): Promise<boolean> {
  // The server rejects the whole event when a list is invalid, so a list
  // that fails the same check is not worth sending.
  const invalid = [
    payload.scoringEvents === undefined ? null : validateScoringEvents(payload.scoringEvents),
    payload.commandsExecuted === undefined ? null : validateTelemetryCommands(payload.commandsExecuted),
  ].find((check) => check !== null && !check.ok);
  if (invalid && !invalid.ok) {
    console.error("Gameplay telemetry not sent: invalid field", invalid.error);
    return false;
  }

  const body = JSON.stringify(payload);
  const preferBeacon = options.preferBeacon ?? true;

  try {
    if (
      preferBeacon &&
      typeof navigator !== "undefined" &&
      typeof navigator.sendBeacon === "function"
    ) {
      const blob = new Blob([body], { type: "application/json" });
      const queued = navigator.sendBeacon("/api/gameplay", blob);
      if (queued) {
        return true;
      }
    }
  } catch {
    // Fall back to fetch below.
  }

  if (typeof fetch !== "function") {
    return false;
  }

  try {
    const response = await fetch("/api/gameplay", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true,
    });
    return response.ok;
  } catch {
    return false;
  }
}
