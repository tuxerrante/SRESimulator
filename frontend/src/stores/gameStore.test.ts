import { describe, expect, it, beforeEach, vi } from "vitest";
import { useGameStore } from "./gameStore";
import { buildGameplayTelemetryPayload } from "@/lib/gameplayTelemetry";
import type { Scenario } from "@shared/types/game";
import type { ChatMessage } from "@shared/types/chat";
import {
  MAX_SCORING_EVENTS,
  MAX_SCORING_REASON_BYTES,
  validateScoringEvents,
  type ScoringEvent,
} from "@shared/types/scoring";
import {
  SIXTY_EVENT_GAME_SCORE,
  buildSixtyEventGame,
} from "@shared/testing/scoring-fixtures";
import type { GithubViewer } from "@shared/auth/viewer";
import { loadRecentScenarioTitles } from "@/lib/recent-scenarios";

const mockStorage = new Map<string, string>();
const localStorageMock: Storage = {
  getItem: vi.fn((key: string) => mockStorage.get(key) ?? null),
  setItem: vi.fn((key: string, value: string) => { mockStorage.set(key, value); }),
  removeItem: vi.fn((key: string) => { mockStorage.delete(key); }),
  clear: vi.fn(() => { mockStorage.clear(); }),
  get length() { return mockStorage.size; },
  key: vi.fn((i: number) => [...mockStorage.keys()][i] ?? null),
};
Object.defineProperty(globalThis, "localStorage", { value: localStorageMock, writable: true });

const mockScenario: Scenario = {
  id: "scenario_test",
  platform: "openshift",
  title: "Test Scenario",
  difficulty: "easy",
  description: "A test scenario",
  incidentTicket: {
    id: "IcM-TEST",
    severity: "Sev4",
    title: "Test Incident",
    description: "Test description",
    customerImpact: "None",
    reportedTime: new Date().toISOString(),
    clusterName: "test-cluster",
    region: "eastus",
  },
  clusterContext: {
    name: "test-cluster",
    version: "4.19.9",
    region: "eastus",
    nodeCount: 6,
    status: "Degraded",
    recentEvents: ["Event 1"],
    alerts: [
      {
        name: "TestAlert",
        severity: "warning",
        message: "Test alert",
        firingTime: new Date().toISOString(),
      },
    ],
    upgradeHistory: [],
  },
};

describe("gameStore", () => {
  beforeEach(() => {
    useGameStore.getState().resetGame();
  });

  describe("initial state", () => {
    it("starts with idle status", () => {
      const state = useGameStore.getState();
      expect(state.status).toBe("idle");
      expect(state.scenario).toBeNull();
      expect(state.sessionToken).toBeNull();
      expect(state.messages).toEqual([]);
      expect(state.currentPhase).toBe("reading");
      expect(state.commandCount).toBe(0);
    });
  });

  describe("startGame", () => {
    it("sets playing status and initializes game state", () => {
      useGameStore.getState().setSelectedPlatform("aks");
      useGameStore.getState().startGame(mockScenario, "token-123");
      const state = useGameStore.getState();

      expect(state.status).toBe("playing");
      expect(state.selectedPlatform).toBe("openshift");
      expect(state.scenario).toEqual(mockScenario);
      expect(state.sessionToken).toBe("token-123");
      expect(state.startTime).not.toBeNull();
      expect(state.currentPhase).toBe("reading");
      expect(state.phaseHistory).toEqual(["reading"]);
      expect(state.messages).toEqual([]);
      expect(state.commandCount).toBe(0);
    });

    it("remembers the scenario title for the next scenario request", () => {
      useGameStore.getState().startGame(mockScenario, "token-123");
      expect(loadRecentScenarioTitles()[0]).toBe(mockScenario.title);
    });
  });

  describe("endGame", () => {
    it("sets completed status and records end time", () => {
      useGameStore.getState().startGame(mockScenario, "token-123");
      useGameStore.getState().endGame();
      const state = useGameStore.getState();

      expect(state.status).toBe("completed");
      expect(state.endTime).not.toBeNull();
    });
  });

  describe("resetGame", () => {
    it("returns to idle state", () => {
      useGameStore.getState().setSelectedPlatform("aro-hcp");
      useGameStore.getState().startGame(mockScenario, "token-123");
      useGameStore.getState().resetGame();
      const state = useGameStore.getState();

      expect(state.status).toBe("idle");
      expect(state.selectedPlatform).toBe("openshift");
      expect(state.scenario).toBeNull();
      expect(state.messages).toEqual([]);
    });
  });

  describe("messages", () => {
    it("adds messages", () => {
      const msg: ChatMessage = {
        id: "1",
        role: "user",
        content: "Hello",
        timestamp: Date.now(),
      };
      useGameStore.getState().addMessage(msg);

      expect(useGameStore.getState().messages).toHaveLength(1);
      expect(useGameStore.getState().messages[0].content).toBe("Hello");
    });

    it("updates last assistant message", () => {
      const userMsg: ChatMessage = {
        id: "1",
        role: "user",
        content: "Hello",
        timestamp: Date.now(),
      };
      const assistantMsg: ChatMessage = {
        id: "2",
        role: "assistant",
        content: "",
        timestamp: Date.now(),
      };

      useGameStore.getState().addMessage(userMsg);
      useGameStore.getState().addMessage(assistantMsg);
      useGameStore.getState().updateLastAssistantMessage("Streamed content");

      const messages = useGameStore.getState().messages;
      expect(messages[1].content).toBe("Streamed content");
    });

    it("dates a reply when it arrives, so a retry is newer than what ran in between", () => {
      useGameStore.getState().addMessage({ id: "1", role: "assistant", content: "", timestamp: 1 });
      useGameStore.getState().updateLastAssistantMessage("Done.");
      expect(useGameStore.getState().messages[0].timestamp).toBeGreaterThan(1);
    });

    it("does not update if last message is from user", () => {
      const userMsg: ChatMessage = {
        id: "1",
        role: "user",
        content: "Hello",
        timestamp: Date.now(),
      };
      useGameStore.getState().addMessage(userMsg);
      useGameStore.getState().updateLastAssistantMessage("Should not apply");

      expect(useGameStore.getState().messages[0].content).toBe("Hello");
    });
  });

  describe("phases", () => {
    it("sets phase and adds to history", () => {
      useGameStore.getState().setPhase("context");
      const state = useGameStore.getState();

      expect(state.currentPhase).toBe("context");
      expect(state.phaseHistory).toContain("context");
    });

    it("does not duplicate phase in history", () => {
      useGameStore.getState().setPhase("context");
      useGameStore.getState().setPhase("context");

      expect(
        useGameStore.getState().phaseHistory.filter((p) => p === "context")
      ).toHaveLength(1);
    });
  });

  describe("terminal entries", () => {
    it("adds terminal entries and increments command count", () => {
      useGameStore.getState().addTerminalEntry({
        id: "1",
        command: "oc get nodes",
        output: "...",
        timestamp: Date.now(),
        exitCode: 0,
        type: "oc",
      });

      expect(useGameStore.getState().terminalEntries).toHaveLength(1);
      expect(useGameStore.getState().commandCount).toBe(1);
    });
  });

  describe("scoring", () => {
    it("scores nothing more once the game has ended", () => {
      useGameStore.getState().startGame(mockScenario, "token");
      useGameStore.getState().endGame();
      useGameStore.getState().addScoringEvent({
        type: "penalty", dimension: "safety", points: 5, reason: "late command", timestamp: 1,
      });
      expect(useGameStore.getState().scoringEvents).toEqual([]);
    });

    it("recalculates score from events", () => {
      const bonus: ScoringEvent = {
        type: "bonus",
        dimension: "safety",
        points: 10,
        reason: "Good",
        timestamp: Date.now(),
      };
      const penalty: ScoringEvent = {
        type: "penalty",
        dimension: "safety",
        points: 3,
        reason: "Bad",
        timestamp: Date.now(),
      };

      useGameStore.getState().addScoringEvent(bonus);
      useGameStore.getState().addScoringEvent(penalty);
      useGameStore.getState().recalculateScore();

      const score = useGameStore.getState().score;
      expect(score.safety).toBe(7);
      expect(score.total).toBe(7);
    });

    it("clamps scores to 0-25 range", () => {
      useGameStore.getState().addScoringEvent({
        type: "bonus",
        dimension: "efficiency",
        points: 30,
        reason: "Over max",
        timestamp: Date.now(),
      });
      useGameStore.getState().recalculateScore();

      expect(useGameStore.getState().score.efficiency).toBe(25);

      useGameStore.getState().addScoringEvent({
        type: "penalty",
        dimension: "accuracy",
        points: 50,
        reason: "Under min",
        timestamp: Date.now(),
      });
      useGameStore.getState().recalculateScore();

      expect(useGameStore.getState().score.accuracy).toBe(0);
    });

    it("computes total as sum of all dimensions", () => {
      useGameStore.getState().addScoringEvent({
        type: "bonus",
        dimension: "efficiency",
        points: 10,
        reason: "a",
        timestamp: Date.now(),
      });
      useGameStore.getState().addScoringEvent({
        type: "bonus",
        dimension: "safety",
        points: 15,
        reason: "b",
        timestamp: Date.now(),
      });
      useGameStore.getState().addScoringEvent({
        type: "bonus",
        dimension: "documentation",
        points: 5,
        reason: "c",
        timestamp: Date.now(),
      });
      useGameStore.getState().addScoringEvent({
        type: "bonus",
        dimension: "accuracy",
        points: 20,
        reason: "d",
        timestamp: Date.now(),
      });
      useGameStore.getState().recalculateScore();

      const score = useGameStore.getState().score;
      expect(score.total).toBe(50);
    });

    it("shows the leaderboard's score for a 60-event game", () => {
      // backend/src/routes/gameplay.test.ts submits the same events and
      // asserts /api/scores returns this same score.
      for (const event of buildSixtyEventGame()) {
        useGameStore.getState().addScoringEvent(event);
        useGameStore.getState().recalculateScore();
      }

      expect(useGameStore.getState().scoringEvents).toHaveLength(60);
      expect(useGameStore.getState().score).toEqual(SIXTY_EVENT_GAME_SCORE);
    });

    it("records only events the server accepts, without changing what they score", () => {
      const add = useGameStore.getState().addScoringEvent;
      add({ type: "bonus", dimension: "efficiency", points: 40, reason: "x".repeat(300), timestamp: 1 });
      add({ type: "bonus", dimension: "speed" as ScoringEvent["dimension"], points: 3, reason: "Unknown", timestamp: 2 });
      add({ type: "bonus", dimension: "safety", points: 2.5, reason: "Fractional", timestamp: 3 });
      add({ type: "penalty", dimension: "accuracy", points: 3, reason: "Kept", timestamp: 4 });
      useGameStore.getState().recalculateScore();

      const { scoringEvents, score } = useGameStore.getState();
      expect(scoringEvents).toEqual([
        { type: "bonus", dimension: "efficiency", points: 25, reason: "x".repeat(MAX_SCORING_REASON_BYTES), timestamp: 1 },
        { type: "penalty", dimension: "accuracy", points: 3, reason: "Kept", timestamp: 4 },
      ]);
      expect(validateScoringEvents(scoringEvents).ok).toBe(true);
      expect(score.efficiency).toBe(25);
      expect(score.total).toBe(25);
    });

    it("never splits a surrogate pair when it shortens a reason", () => {
      const reason = `${"x".repeat(MAX_SCORING_REASON_BYTES - 1)}\u{1F525}tail`;
      useGameStore.getState().addScoringEvent({
        type: "bonus", dimension: "safety", points: 1, reason, timestamp: 1,
      });

      expect(useGameStore.getState().scoringEvents[0].reason).toBe(
        "x".repeat(MAX_SCORING_REASON_BYTES - 1),
      );
    });

    it("keeps a 200-event game with CJK reasons under the 64 KiB body limit", () => {
      const store = useGameStore.getState();
      store.startGame(mockScenario, "s".repeat(64));
      for (let i = 0; i < 50; i++) {
        store.addTerminalEntry({
          id: `cmd-${i}`, command: "c".repeat(200), output: "", timestamp: i, exitCode: 0, type: "oc",
        });
      }
      for (let i = 0; i < MAX_SCORING_EVENTS; i++) {
        store.addScoringEvent({
          type: "penalty",
          dimension: "documentation",
          points: 25,
          reason: "障害の根本原因を特定しました".repeat(20),
          timestamp: 1_765_650_000_000 + i,
        });
      }

      const payload = buildGameplayTelemetryPayload(useGameStore.getState(), "completed");
      const bytes = new TextEncoder().encode(JSON.stringify(payload)).length;

      expect(payload.scoringEvents).toHaveLength(MAX_SCORING_EVENTS);
      expect(validateScoringEvents(payload.scoringEvents).ok).toBe(true);
      expect(bytes).toBeLessThan(64 * 1024);
    });

    it("keeps the worst-case completion payload under the 64 KiB body limit", () => {
      const store = useGameStore.getState();
      store.startGame(mockScenario, "s".repeat(64));
      // More commands than are sent, each long, quoted and non-Latin.
      for (let i = 0; i < 120; i++) {
        store.addTerminalEntry({
          id: `cmd-${i}`,
          command: `oc get pods -o jsonpath='{"name": "障害"}' ${"x".repeat(300)}`,
          output: "",
          timestamp: i,
          exitCode: 0,
          type: "oc",
        });
      }
      for (let i = 0; i < MAX_SCORING_EVENTS; i++) {
        store.addScoringEvent({
          type: "penalty",
          dimension: "documentation",
          points: 25,
          reason: `"障害" ${"r".repeat(300)}`,
          timestamp: 1_765_650_000_000 + i,
        });
      }

      const payload = buildGameplayTelemetryPayload(useGameStore.getState(), "completed");
      const bytes = new TextEncoder().encode(JSON.stringify(payload)).length;

      expect(bytes).toBeLessThan(64 * 1024);
      expect(payload.scoringEvents).toHaveLength(MAX_SCORING_EVENTS);
      expect(payload.commandsExecuted).toHaveLength(50);
      expect(validateScoringEvents(payload.scoringEvents).ok).toBe(true);
    });

    it("stops recording at the submission bound, so the shown score is the submitted one", () => {
      const add = useGameStore.getState().addScoringEvent;
      for (let i = 0; i < MAX_SCORING_EVENTS; i++) {
        add({ type: "penalty", dimension: "safety", points: 0, reason: "filler", timestamp: i });
      }
      add({ type: "bonus", dimension: "safety", points: 5, reason: "past the bound", timestamp: 999 });
      useGameStore.getState().recalculateScore();

      expect(useGameStore.getState().scoringEvents).toHaveLength(MAX_SCORING_EVENTS);
      expect(useGameStore.getState().score.total).toBe(0);
      expect(validateScoringEvents(useGameStore.getState().scoringEvents).ok).toBe(true);
    });
  });

  describe("nickname", () => {
    beforeEach(() => {
      mockStorage.clear();
      vi.clearAllMocks();
      useGameStore.setState({ nickname: null });
    });

    it("setNickname updates the store and writes to localStorage", () => {
      useGameStore.getState().setNickname("onCallHero");

      expect(useGameStore.getState().nickname).toBe("onCallHero");
      expect(localStorageMock.setItem).toHaveBeenCalledWith("sre-nickname", "onCallHero");
      expect(mockStorage.get("sre-nickname")).toBe("onCallHero");
    });

    it("trims whitespace and normalizes empty to null", () => {
      useGameStore.getState().setNickname("  hero  ");
      expect(useGameStore.getState().nickname).toBe("hero");
      expect(mockStorage.get("sre-nickname")).toBe("hero");

      useGameStore.getState().setNickname("   ");
      expect(useGameStore.getState().nickname).toBeNull();
      expect(localStorageMock.removeItem).toHaveBeenCalledWith("sre-nickname");
      expect(mockStorage.has("sre-nickname")).toBe(false);
    });

    it("truncates anonymous nicknames longer than 20 characters", () => {
      const longName = "abcdefghij".repeat(5);
      useGameStore.getState().setNickname(longName);

      expect(useGameStore.getState().nickname).toHaveLength(20);
      expect(mockStorage.get("sre-nickname")).toHaveLength(20);
    });

    it("hydrateNickname reads from localStorage and normalizes", () => {
      mockStorage.set("sre-nickname", "  hero  ");
      useGameStore.setState({ nickname: null });
      useGameStore.getState().hydrateNickname();
      expect(useGameStore.getState().nickname).toBe("hero");

      const longName = "abcdefghij".repeat(5);
      mockStorage.set("sre-nickname", longName);
      useGameStore.setState({ nickname: null });
      useGameStore.getState().hydrateNickname();
      expect(useGameStore.getState().nickname).toHaveLength(20);
    });

    it("restores the anonymous callsign after signing out", () => {
      useGameStore.getState().setNickname("anonymous");
      useGameStore.getState().setViewer({
        kind: "github",
        githubUserId: "12345",
        githubLogin: "octocat",
        displayName: "The Octocat",
        avatarUrl: null,
      });

      expect(useGameStore.getState().nickname).toBe("octocat");

      useGameStore.getState().clearViewer();

      expect(useGameStore.getState().nickname).toBe("anonymous");
    });

    it("resetGame preserves the nickname", () => {
      useGameStore.getState().setNickname("keeper");
      useGameStore.getState().startGame(mockScenario, "tok-1");
      useGameStore.getState().resetGame();

      expect(useGameStore.getState().nickname).toBe("keeper");
      expect(useGameStore.getState().status).toBe("idle");
    });

    it("startGame preserves the nickname", () => {
      useGameStore.getState().setNickname("player1");
      useGameStore.getState().startGame(mockScenario, "tok-2");

      expect(useGameStore.getState().nickname).toBe("player1");
      expect(useGameStore.getState().status).toBe("playing");
    });
  });

  describe("selected platform", () => {
    beforeEach(() => {
      mockStorage.clear();
      useGameStore.setState({ selectedPlatform: "openshift" });
    });

    it("persists the selected platform in the store", () => {
      useGameStore.getState().setSelectedPlatform("aro-hcp");

      expect(useGameStore.getState().selectedPlatform).toBe("aro-hcp");
      expect(mockStorage.get("sre-platform")).toBe("aro-hcp");
    });

    it("hydrates a stored platform value", () => {
      mockStorage.set("sre-platform", "aks");
      useGameStore.getState().hydrateSelectedPlatform();

      expect(useGameStore.getState().selectedPlatform).toBe("aks");
    });
  });

  describe("viewer auth state", () => {
    const viewer: GithubViewer = {
      kind: "github",
      githubUserId: "12345",
      githubLogin: "octocat",
      displayName: "The Octocat",
      avatarUrl: null,
    };

    it("starts with an anonymous access policy", () => {
      const state = useGameStore.getState();

      expect(state.viewer).toBeNull();
      expect(state.accessPolicy.authKind).toBe("anonymous");
      expect(state.accessPolicy.allowedDifficulties).toEqual(["easy"]);
    });

    it("stores a GitHub viewer and upgrades the access policy", () => {
      useGameStore.getState().setViewer(viewer);
      const state = useGameStore.getState();

      expect(state.viewer).toEqual(viewer);
      expect(state.accessPolicy.authKind).toBe("github");
      expect(state.accessPolicy.allowedDifficulties).toEqual(["easy", "medium", "hard"]);
    });

    it("clears a GitHub viewer back to anonymous access", () => {
      useGameStore.getState().setViewer(viewer);
      useGameStore.getState().clearViewer();
      const state = useGameStore.getState();

      expect(state.viewer).toBeNull();
      expect(state.accessPolicy.authKind).toBe("anonymous");
      expect(state.accessPolicy.allowedDifficulties).toEqual(["easy"]);
    });
  });
});

describe("terminal watches", () => {
  beforeEach(() => useGameStore.getState().resetGame());
  const entry = (id: string, timestamp: number, durationMs?: number) => ({
    id,
    command: durationMs === undefined ? "oc get nodes" : "oc get machines -n openshift-machine-api -w",
    output: "",
    timestamp,
    exitCode: 0,
    type: "oc" as const,
    ...(durationMs === undefined ? {} : { watch: { events: [], durationMs } }),
  });
  const watchOf = (id: string) =>
    useGameStore.getState().terminalEntries.find((candidate) => candidate.id === id)?.watch;

  it("ends a running watch when the next command runs, not one already over", () => {
    const store = useGameStore.getState();
    store.addTerminalEntry(entry("over", 0, 1_000));
    store.addTerminalEntry(entry("running", 5_000, 60_000));
    store.addTerminalEntry(entry("next", 20_000));
    expect(watchOf("over")?.stoppedAt).toBeUndefined();
    expect(watchOf("running")?.stoppedAt).toBe(20_000);
  });

  it("stops one watch on request", () => {
    useGameStore.getState().addTerminalEntry(entry("running", 5_000, 60_000));
    useGameStore.getState().stopWatch("running", 9_000);
    expect(watchOf("running")?.stoppedAt).toBe(9_000);
  });
});
