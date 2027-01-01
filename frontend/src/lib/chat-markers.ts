import type { ScoringEvent } from "@shared/types/scoring";
import {
  INLINE_CHANGED,
  resolveTurnFeedback,
  toScoringEvent,
  type ResolvedTurnFeedback,
  type TurnFeedback,
} from "@shared/types/turn-feedback";

export interface TurnScoring extends Omit<ResolvedTurnFeedback, "scores"> {
  events: ScoringEvent[];
}

/**
 * What one finished reply does to the game: the phase it leaves, the scoring
 * events it adds and whether it resolves the scenario. The reply's
 * `turn_feedback` call wins over inline `[PHASE:...]`/`[SCORE:...]` markers
 * in its text (a provider without tool calling, or an older transcript), so a
 * reply is scored once.
 */
export function scoreTurn(content: string, feedback: TurnFeedback | null): TurnScoring {
  const { scores, ...verdict } = resolveTurnFeedback(content, feedback);
  const now = Date.now();
  return { ...verdict, events: scores.map((score) => toScoringEvent(score, now)) };
}

/** A reply as the player sees it, without the control markers. */
export function visibleReply(content: string): string {
  return content
    .replace(/\[PHASE:\w+\]/g, "")
    .replace(/\[SCORE:\w+:[+-]\d+:[^\]]+\]/g, "")
    .replace(INLINE_CHANGED, "")
    .replace(/\[RESOLVED\]/g, "")
    .trim();
}
