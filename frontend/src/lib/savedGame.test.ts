import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGameStore } from "@/stores/gameStore";
import type { ChatMessage } from "@shared/types/chat";
import type { PlayerScenario } from "@shared/types/game";
import { CONNECTION_LOST_MESSAGE } from "./api-client";
import { REPLY_CUT_OFF_MESSAGE, cutOffUserMessage } from "./savedGame";

const KEY = "sre-game";
const scenario = { id: "s", platform: "openshift", title: "Machine loss", difficulty: "easy" } as PlayerScenario;
const message = (role: ChatMessage["role"], content: string): ChatMessage => ({
  id: `${role}-${content}`, role, content, timestamp: 1,
});
const store = () => useGameStore.getState();

/** Empties the store as a reload does; the tab's storage stays. */
function reload(): boolean {
  const saved = sessionStorage.getItem(KEY);
  store().setStreaming(false);
  store().setExecuting(false);
  store().resetGame();
  if (saved !== null) sessionStorage.setItem(KEY, saved);
  return store().hydrateGame();
}

describe("saved game", () => {
  beforeEach(() => {
    store().resetGame();
    sessionStorage.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    store().resetGame();
  });

  it("brings the whole game back after a reload", () => {
    store().startGame(scenario, "token");
    store().addMessage(message("user", "hello"));
    store().addMessage(message("assistant", "What do you see?"));
    store().setPhase("context");
    store().setCheckedDashboard(true);
    store().addTerminalEntry({ id: "1", command: "oc get nodes", output: "x", timestamp: 1, exitCode: 0, type: "oc" });
    store().addScoringEvent({ type: "bonus", dimension: "safety", points: 5, reason: "r", timestamp: 1 });
    store().recalculateScore();
    const { startTime } = store();

    expect(reload()).toBe(true);
    expect(store()).toMatchObject({
      status: "playing", sessionToken: "token", scenario, startTime, currentPhase: "context",
      phaseHistory: ["reading", "context"], checkedDashboard: true, commandCount: 1,
      score: { safety: 5, total: 5 }, isStreaming: false, isExecuting: false,
    });
    expect(store().messages.map(({ content }) => content)).toEqual(["hello", "What do you see?"]);
    expect(store().terminalEntries).toHaveLength(1);
  });

  it.each([
    ["while it streams", () => store().updateLastAssistantMessage("Half a rep")],
    ["after the browser aborted the request", () => {
      store().updateLastAssistantMessage(CONNECTION_LOST_MESSAGE);
      store().setLastTurnFailed(true);
      store().setStreaming(false);
    }],
  ])("turns a reply cut by the reload into a failed turn that can be retried (%s)", (_name, cut) => {
    store().startGame(scenario, "token");
    store().addMessage(message("user", "first"));
    store().addMessage(message("assistant", "answer"));
    store().addMessage(message("user", "second"));
    store().addMessage(message("assistant", ""));
    store().setStreaming(true);
    cut();

    reload();
    expect(store().messages.map(({ content, failed }) => [content, Boolean(failed)])).toEqual([
      ["first", false], ["answer", false], ["second", true], [REPLY_CUT_OFF_MESSAGE, true],
    ]);
    expect(cutOffUserMessage(store().messages)).toBe("second");
    expect(cutOffUserMessage(store().messages.slice(0, 2))).toBeNull();
  });

  it("forgets what a command cut by the reload had already scored", () => {
    store().startGame(scenario, "token");
    store().setExecuting(true);
    store().addScoringEvent({ type: "penalty", dimension: "safety", points: 5, reason: "r", timestamp: 1 });

    reload();
    expect(store().scoringEvents).toEqual([]);
    expect(store().isExecuting).toBe(false);
  });

  it("does not clear a saved game when the store changes before it is loaded", () => {
    store().startGame(scenario, "token");
    const saved = sessionStorage.getItem(KEY) ?? "";
    store().resetGame();
    expect(sessionStorage.getItem(KEY)).toBeNull();

    sessionStorage.setItem(KEY, saved);
    store().setAuthConfigured(true);
    expect(store().hydrateGame()).toBe(true);
  });

  it("drops a broken save and one older than the server keeps a session", () => {
    sessionStorage.setItem(KEY, "{broken");
    expect(store().hydrateGame()).toBe(false);

    store().startGame(scenario, "token");
    useGameStore.setState({ startTime: Date.now() - 25 * 60 * 60 * 1000 });
    expect(reload()).toBe(false);
    expect(store().status).toBe("idle");
  });

  it("keeps the game playable when the storage is full or refused", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    store().startGame(scenario, "token");
    store().addMessage(message("user", "hello"));
    expect(store().messages).toHaveLength(1);
  });
});
