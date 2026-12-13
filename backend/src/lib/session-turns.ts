import { logLine, infraErrorFields } from "./log-line";
import type { Response } from "express";
import { getSessionAiTurnCap } from "./session-limits";
import { getSessionStore, type GameSession } from "./storage";

/**
 * A reserved turn is kept only once the model has actually answered. Every
 * other way the request can end -- the shared budget refusing it, a provider
 * throttle or quota error, a timeout or failure before any model content, a
 * simulated fallback -- hands it back in `settle`, so a player is charged
 * for answers they got and nothing else.
 */
export interface ReservedAiTurn {
  allowed: true;
  /** The model produced content for this request: keep the turn. */
  markAnswered(): void;
  /**
   * Hand the turn back unless `markAnswered` was called. Idempotent and never
   * throws, so a route can call it from `finally`.
   */
  settle(): Promise<void>;
}

type SessionAiTurn =
  | ReservedAiTurn
  | { allowed: false; reason: "capped"; cap: number }
  | { allowed: false; reason: "not-live" };

/**
 * Reserve one provider-backed turn for `session`, refreshing its activity.
 *
 * The store refuses atomically at the cap and writes nothing when it does,
 * so concurrent requests at the last turn cannot both spend it, and a refusal
 * has nothing to hand back.
 *
 * `not-live` means the session stopped being playable between the route's
 * read and this write: consumed by a score submission, past the hard TTL or
 * idle. The route answers it like any invalid session, with no provider call.
 */
export async function reserveSessionAiTurn(session: GameSession): Promise<SessionAiTurn> {
  const cap = getSessionAiTurnCap(session.difficulty);
  const store = getSessionStore();
  const reservation = await store.reserveAiTurn(session.token, cap);
  if (reservation === "capped") {
    return { allowed: false, reason: "capped", cap };
  }
  if (reservation === "not-live") {
    return { allowed: false, reason: "not-live" };
  }

  let open = true;
  let answered = false;
  return {
    allowed: true,
    markAnswered: () => {
      answered = true;
    },
    settle: async () => {
      if (!open || answered) return;
      open = false;
      try {
        await store.releaseAiTurn(session.token);
      } catch (error) {
        logLine("warn", "[session-limits] could not release an AI turn", infraErrorFields(error));
      }
    },
  };
}

/**
 * Refresh a session's idle clock on a request that does not spend a turn (mock
 * mode). Best-effort: a failed write costs at most an earlier idle expiry, so
 * it must not fail the request that triggered it.
 */
export async function touchSession(session: GameSession): Promise<void> {
  try {
    await getSessionStore().touch(session.token);
  } catch (error) {
    logLine("warn", "[session-limits] could not refresh session activity", infraErrorFields(error));
  }
}

/** Header a client can read without parsing the body. */
const SESSION_LIMIT_HEADER = "x-sresim-session-limit";

export function markSessionLimitReached(res: Response): void {
  res.setHeader(SESSION_LIMIT_HEADER, "reached");
}
