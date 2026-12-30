import { GAME_SESSION_TTL_MS } from "@shared/auth/constants";
import type { ChatMessage } from "@shared/types/chat";
import type { PlayerScenario } from "@shared/types/game";
import { CONNECTION_LOST_MESSAGE } from "@/lib/api-client";

export const SAVED_GAME_KEY = "sre-game";

export const REPLY_CUT_OFF_MESSAGE =
  "The Dungeon Master's reply was cut off before it finished. Please try again.";

interface SavedGame {
  scenario: PlayerScenario | null;
  sessionToken: string | null;
  startTime: number | null;
  messages: ChatMessage[];
}

/**
 * Whether a reload cut the last reply. It is saved empty, or as a lost
 * connection: a browser aborts the request before it leaves the page.
 */
export function replyWasCut(messages: readonly ChatMessage[]): boolean {
  const reply = messages.at(-1);
  if (reply?.role !== "assistant" || reply.feedback) return false;
  return !reply.content || reply.content === CONNECTION_LOST_MESSAGE;
}

// The game lives in this tab's sessionStorage. Without storage (private mode,
// quota) it still plays, but a reload loses it.

/**
 * Takes the whole store; JSON leaves out its actions. The signed-in player is
 * needed too: /game never asks the server who is playing.
 */
export function saveGame(game: SavedGame): void {
  try {
    globalThis.sessionStorage?.setItem(SAVED_GAME_KEY, JSON.stringify(game));
  } catch { /* restricted or full storage */ }
}

export function clearSavedGame(): void {
  try {
    globalThis.sessionStorage?.removeItem(SAVED_GAME_KEY);
  } catch { /* restricted storage */ }
}

export function loadSavedGame(): SavedGame | null {
  try {
    const game = JSON.parse(globalThis.sessionStorage?.getItem(SAVED_GAME_KEY) ?? "null") as SavedGame | null;
    if (!game?.scenario || !game.sessionToken) return null;
    if (Date.now() - (game.startTime ?? 0) > GAME_SESSION_TTL_MS) return null;
    return game;
  } catch {
    return null;
  }
}
