import type { ChatMessage } from "@shared/types/chat";
import type { PlayerScenario } from "@shared/types/game";
import { CONNECTION_LOST_MESSAGE } from "@/lib/api-client";

const SAVED_GAME_KEY = "sre-game";
/** The backend's hard limit on a session (SESSION_TTL_MS): an older game cannot continue. */
const MAX_GAME_AGE_MS = 24 * 60 * 60 * 1000;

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

/** The player's message to offer again when the last reply was cut off, else null. */
export function cutOffUserMessage(messages: readonly ChatMessage[]): string | null {
  if (messages.at(-1)?.content !== REPLY_CUT_OFF_MESSAGE) return null;
  const asked = messages.at(-2);
  return asked?.role === "user" ? asked.content : null;
}

// The game lives in this tab's sessionStorage. Without storage (private mode,
// quota) it still plays, but a reload loses it.

/** JSON leaves out the store's actions. */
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
    if (Date.now() - (game.startTime ?? 0) > MAX_GAME_AGE_MS) return null;
    return game;
  } catch {
    return null;
  }
}
