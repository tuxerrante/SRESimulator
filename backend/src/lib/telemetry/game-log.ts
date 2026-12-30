import type { Difficulty } from "../../../../shared/types/game";
import type { GameplayLifecycleState } from "../../../../shared/types/gameplay";
import type { TrafficSource } from "../../../../shared/types/leaderboard";
import type { PlatformId } from "../../../../shared/types/platform";
import { AiQuotaExhaustedError, AiThrottledError } from "../ai-providers/types";
import { errorIdentity, logLine } from "../log-line";

// Dashboards and alert rules parse these two lines: a renamed event or field
// needs the same change there (docs/operations/oci/README.md, step 8).

/** Why a player's message got no complete reply. */
export type ChatFailureReason =
  | "not_configured"
  /** The per-minute or the player's own daily AI limit answered, as intended. */
  | "budget_refused"
  | "budget_exhausted"
  | "budget_unavailable"
  | "throttled"
  | "timeout"
  | "empty_reply"
  /** The provider stopped after part of the text. */
  | "cut_off"
  | "error";

/** One line per message that got no complete reply, whatever was tried before giving up. */
export function logChatFailure(reason: ChatFailureReason, error?: unknown): void {
  logLine("error", "[chat-failure]", { reason, ...(error === undefined ? {} : errorIdentity(error)) });
}

export function chatFailureReason(error: unknown, timedOut: boolean): ChatFailureReason {
  if (timedOut) return "timeout";
  if (error instanceof AiQuotaExhaustedError) return "budget_exhausted";
  if (error instanceof AiThrottledError) return "throttled";
  return "error";
}

/** From the budget header, which names the cause also when the refusal is already written. */
export function budgetFailureReason(budgetHeader: unknown): ChatFailureReason {
  switch (budgetHeader) {
    case "minute-exhausted":
    case "viewer-exhausted":
      return "budget_refused";
    case "store-unavailable":
      return "budget_unavailable";
    default:
      return "budget_exhausted";
  }
}

export interface GameplayLogEntry {
  lifecycleState: GameplayLifecycleState;
  platform: PlatformId;
  difficulty: Difficulty;
  trafficSource: TrafficSource;
  chatMessages?: number;
  commands?: number;
  failedReplies?: number;
  /** The player left with a message the mentor had not answered. */
  leftUnanswered?: boolean;
  /** A later "abandoned" of a game that already has one: the player reloaded before. */
  repeat?: boolean;
  minutes?: number;
  grade?: string;
}

/** One line per recorded game event: counts only, no player name, token, title or text. */
export function logGameplayEvent(entry: GameplayLogEntry): void {
  logLine("log", "[gameplay]", { ...entry });
}
