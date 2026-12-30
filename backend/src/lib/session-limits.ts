import type { Difficulty } from "../../../shared/types/game";
import { parsePositiveIntEnv } from "./env";

/** Hard lifetime of a game session, counted from its start. */
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

/** What a player sees when the session is over: idle too long, too old, or already scored. */
export const SESSION_EXPIRED_MESSAGE =
  "This incident has expired and cannot continue. Go back to the home page to start a new one.";

const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 2 * 60 * 60 * 1000;

const DEFAULT_AI_TURN_CAPS: Record<Difficulty, number> = {
  easy: 40,
  medium: 60,
  hard: 80,
};

const AI_TURN_CAP_ENV: Record<Difficulty, string> = {
  easy: "SESSION_AI_TURN_CAP_EASY",
  medium: "SESSION_AI_TURN_CAP_MEDIUM",
  hard: "SESSION_AI_TURN_CAP_HARD",
};

/**
 * How long a session may go without a chat or command request before it
 * expires. Independent of `SESSION_TTL_MS`: a session ends at whichever comes
 * first.
 */
export function getSessionIdleTimeoutMs(): number {
  return parsePositiveIntEnv(
    process.env.SESSION_IDLE_TIMEOUT_MS,
    DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  );
}

/**
 * The number of provider-backed chat and command turns one session may spend.
 *
 * Bounded per session rather than per minute: at the per-identity rate limit
 * a single player can otherwise spend the whole shared daily budget in about
 * an hour. Harder scenarios get more turns because their optimal paths are
 * longer.
 */
export function getSessionAiTurnCap(difficulty: Difficulty): number {
  return parsePositiveIntEnv(
    process.env[AI_TURN_CAP_ENV[difficulty]],
    DEFAULT_AI_TURN_CAPS[difficulty],
  );
}

const DIFFICULTY_LABEL: Record<Difficulty, string> = {
  easy: "Easy",
  medium: "Medium",
  hard: "Hard",
};

/**
 * The closing line shown to a player whose session ran out of AI turns. Plain
 * text, not model output, so it is the same whatever the provider state is.
 */
export function buildSessionLimitMessage(difficulty: Difficulty, cap: number): string {
  return (
    `Session limit reached: this ${DIFFICULTY_LABEL[difficulty]} investigation has used all ` +
    `${cap} AI turns it is allowed, so the session ends here. Your score so far is final; ` +
    "review the breakdown and submit it, or start a new incident."
  );
}
