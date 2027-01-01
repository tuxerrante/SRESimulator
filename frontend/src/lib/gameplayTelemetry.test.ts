import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildGameplayTelemetryPayload,
  clearCompletionTelemetrySent,
  hasCompletionTelemetryBeenSent,
  markCompletionTelemetrySent,
  scoreToGrade,
  sendGameplayTelemetryEvent,
  sendCompletionTelemetryIfNeeded,
  shouldSendAbandonmentEvent,
} from "./gameplayTelemetry";
import type { GameStatus, Scenario } from "@shared/types/game";
import { MAX_SCORING_EVENTS, type Score, type ScoringEvent } from "@shared/types/scoring";
import type { TerminalEntry } from "@shared/types/terminal";
import type { InvestigationPhase } from "@shared/types/chat";

interface GameplayTelemetryStateFixture {
  status: GameStatus;
  nickname: string | null;
  sessionToken: string | null;
  scenario: Scenario | null;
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

const mockScenario: Scenario = {
  id: "scenario_test",
  platform: "openshift",
  title: "The Sleeping Cluster",
  difficulty: "easy",
  description: "A test incident",
  incidentTicket: {
    id: "IcM-123",
    severity: "Sev2",
    title: "Control plane unavailable",
    description: "API checks are failing",
    customerImpact: "Cluster access degraded",
    reportedTime: new Date("2026-04-18T12:00:00Z").toISOString(),
    clusterName: "test-cluster",
    region: "eastus",
  },
  clusterContext: {
    name: "test-cluster",
    version: "4.19.9",
    region: "eastus",
    nodeCount: 6,
    status: "Degraded",
    recentEvents: [],
    alerts: [],
    upgradeHistory: [],
  },
};

function makeState(overrides: Partial<GameplayTelemetryStateFixture> = {}): GameplayTelemetryStateFixture {
  return {
    status: "playing",
    nickname: "player1",
    sessionToken: "session-123",
    scenario: mockScenario,
    startTime: 1_000,
    currentPhase: "facts",
    phaseHistory: ["reading", "context", "facts"],
    checkedDashboard: true,
    terminalEntries: [
      {
        id: "cmd-1",
        command: "oc get nodes",
        output: "node-1 Ready",
        timestamp: 1_500,
        exitCode: 0,
        type: "oc",
      },
    ],
    commandCount: 1,
    messages: [
      { role: "user", content: "show me the nodes" },
      { role: "assistant", content: "Use `oc get nodes`." },
      { role: "user", content: "done" },
    ],
    isStreaming: false,
    failedReplies: 0,
    lastReplyFailure: null,
    score: {
      efficiency: 20,
      safety: 18,
      documentation: 22,
      accuracy: 24,
      total: 84,
    },
    scoringEvents: [
      {
        type: "bonus",
        dimension: "efficiency",
        points: 5,
        reason: "Quick isolation",
        timestamp: 1_700,
      },
    ],
    ...overrides,
  };
}

describe("scoreToGrade", () => {
  it.each([
    [95, "A"],
    [82, "B"],
    [71, "C"],
    [60, "D"],
    [45, "F"],
  ])("maps %d to %s", (score, expected) => {
    expect(scoreToGrade(score)).toBe(expected);
  });
});

describe("buildGameplayTelemetryPayload", () => {
  it("builds a completed payload from the current game state", () => {
    const state = makeState();

    const payload = buildGameplayTelemetryPayload(state, "completed", 11_000);

    expect(payload).toMatchObject({
      sessionToken: "session-123",
      platform: "openshift",
      lifecycleState: "completed",
      nickname: "player1",
      commandCount: 1,
      chatMessageCount: 2,
      durationMs: 10_000,
      commandsExecuted: ["oc get nodes"],
      scoringEvents: state.scoringEvents,
    });
    // The server derives the total and grade from the events.
    expect(payload).not.toHaveProperty("scoreTotal");
    expect(payload).not.toHaveProperty("grade");
    expect(payload.metadata).toMatchObject({
      currentPhase: "facts",
      phaseHistory: ["reading", "context", "facts"],
      checkedDashboard: true,
      scenarioId: "scenario_test",
      scenarioTitle: "The Sleeping Cluster",
    });
  });

  const failedTurn = [{ role: "user", content: "hello?", failed: true }, { role: "assistant", content: "Error", failed: true }] as const;
  it.each([
    ["a reply still awaited", "abandoned", { isStreaming: true }, true],
    ["a failed last reply", "abandoned", { messages: [...failedTurn], lastReplyFailure: "timeout" }, true],
    ["a failure the player got past", "abandoned", { lastReplyFailure: "timeout" }, false],
    ["a rate limit", "abandoned", { messages: [...failedTurn], lastReplyFailure: "rate_limited" }, false],
    ["a message too long to send", "abandoned", { messages: [...failedTurn], lastReplyFailure: "too_large" }, false],
    // The game ends before the last reply's stream is marked closed.
    ["a completed game", "completed", { isStreaming: true }, false],
  ] as const)("says whether the player left unanswered: %s", (_case, lifecycleState, overrides, leftUnanswered) => {
    const state = makeState({ failedReplies: 2, ...overrides } as Partial<GameplayTelemetryStateFixture>);

    expect(buildGameplayTelemetryPayload(state, lifecycleState).metadata).toMatchObject({
      failedReplies: 2,
      lastReplyFailure: state.lastReplyFailure,
      leftUnanswered,
    });
  });

  it("omits grade and score for a started event", () => {
    const state = makeState();

    const payload = buildGameplayTelemetryPayload(state, "started", 2_500);

    expect(payload.lifecycleState).toBe("started");
    expect(payload).not.toHaveProperty("scoreTotal");
    expect(payload).not.toHaveProperty("grade");
    expect(payload.durationMs).toBe(1_500);
  });

  it("refuses to invent a platform when the active scenario is missing", () => {
    expect(() =>
      buildGameplayTelemetryPayload(
        makeState({ scenario: null }),
        "abandoned",
      ),
    ).toThrow("without an active scenario");
  });
});

describe("shouldSendAbandonmentEvent", () => {
  it("returns true only for in-flight gameplay sessions", () => {
    expect(shouldSendAbandonmentEvent(makeState())).toBe(true);
    expect(shouldSendAbandonmentEvent(makeState({ status: "completed" }))).toBe(false);
    expect(shouldSendAbandonmentEvent(makeState({ status: "idle" }))).toBe(false);
    expect(shouldSendAbandonmentEvent(makeState({ sessionToken: null }))).toBe(false);
    expect(shouldSendAbandonmentEvent(makeState({ scenario: null }))).toBe(false);
  });
});

describe("sendGameplayTelemetryEvent", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(globalThis, "fetch");
    Reflect.deleteProperty(globalThis, "navigator");
    globalThis.sessionStorage?.clear();
  });

  it("falls back to fetch when sendBeacon returns false", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    Object.defineProperty(globalThis, "fetch", {
      value: fetchMock,
      configurable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        sendBeacon: vi.fn().mockReturnValue(false),
      },
      configurable: true,
    });

    sendGameplayTelemetryEvent({
      sessionToken: "session-123",
      platform: "openshift",
      lifecycleState: "abandoned",
    });

    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledWith("/api/gameplay", expect.objectContaining({
      method: "POST",
      keepalive: true,
    }));
  });

  it("uses sendBeacon when the browser queues the event", async () => {
    const fetchMock = vi.fn();
    const sendBeacon = vi.fn().mockReturnValue(true);
    Object.defineProperty(globalThis, "fetch", {
      value: fetchMock,
      configurable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: { sendBeacon },
      configurable: true,
    });

    await expect(sendGameplayTelemetryEvent({
      sessionToken: "session-123",
      platform: "openshift",
      lifecycleState: "completed",
    })).resolves.toBe(true);

    await Promise.resolve();
    expect(sendBeacon).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses fetch when persistence acknowledgment is required", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    const sendBeacon = vi.fn().mockReturnValue(true);
    Object.defineProperty(globalThis, "fetch", {
      value: fetchMock,
      configurable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: { sendBeacon },
      configurable: true,
    });

    await expect(
      sendGameplayTelemetryEvent(
        {
          sessionToken: "session-123",
          platform: "openshift",
          lifecycleState: "completed",
        },
        { preferBeacon: false },
      ),
    ).resolves.toBe(true);

    expect(sendBeacon).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not send scoring events the server would reject", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    const sendBeacon = vi.fn().mockReturnValue(true);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    Object.defineProperty(globalThis, "fetch", {
      value: fetchMock,
      configurable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: { sendBeacon },
      configurable: true,
    });

    await expect(sendGameplayTelemetryEvent({
      sessionToken: "session-123",
      platform: "openshift",
      lifecycleState: "completed",
      scoringEvents: Array.from({ length: MAX_SCORING_EVENTS + 1 }, (_, index) => ({
        type: "bonus",
        dimension: "safety",
        points: 1,
        reason: "filler",
        timestamp: index,
      })),
    }, { preferBeacon: false })).resolves.toBe(false);

    expect(sendBeacon).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining("invalid field"),
      expect.objectContaining({ code: "too_many" }),
    );
  });

  it("returns false when fallback fetch fails", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("network down"));
    Object.defineProperty(globalThis, "fetch", {
      value: fetchMock,
      configurable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        sendBeacon: vi.fn().mockReturnValue(false),
      },
      configurable: true,
    });

    await expect(sendGameplayTelemetryEvent({
      sessionToken: "session-123",
      platform: "openshift",
      lifecycleState: "completed",
    })).resolves.toBe(false);
  });

  it("tracks completion telemetry per session token", () => {
    expect(hasCompletionTelemetryBeenSent("session-123")).toBe(false);
    markCompletionTelemetrySent("session-123");
    expect(hasCompletionTelemetryBeenSent("session-123")).toBe(true);
    clearCompletionTelemetrySent("session-123");
    expect(hasCompletionTelemetryBeenSent("session-123")).toBe(false);
    expect(hasCompletionTelemetryBeenSent("session-456")).toBe(false);
  });

  it("marks completion telemetry only after delivery succeeds", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("network down"));
    Object.defineProperty(globalThis, "fetch", {
      value: fetchMock,
      configurable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        sendBeacon: vi.fn().mockReturnValue(false),
      },
      configurable: true,
    });

    await expect(sendCompletionTelemetryIfNeeded(makeState())).resolves.toBe(false);
    expect(hasCompletionTelemetryBeenSent("session-123")).toBe(false);

    fetchMock.mockResolvedValue({ ok: true });

    await expect(sendCompletionTelemetryIfNeeded(makeState())).resolves.toBe(true);
    expect(hasCompletionTelemetryBeenSent("session-123")).toBe(true);
  });

  it("requires fetch acknowledgment when requested for completion telemetry", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    const sendBeacon = vi.fn().mockReturnValue(true);
    Object.defineProperty(globalThis, "fetch", {
      value: fetchMock,
      configurable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        sendBeacon,
      },
      configurable: true,
    });

    await expect(
      sendCompletionTelemetryIfNeeded(makeState(), { requirePersistenceAck: true }),
    ).resolves.toBe(true);
    expect(sendBeacon).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not trust beacon-only completion marker when persistence acknowledgment is required", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    const sendBeacon = vi.fn().mockReturnValue(true);
    Object.defineProperty(globalThis, "fetch", {
      value: fetchMock,
      configurable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        sendBeacon,
      },
      configurable: true,
    });

    markCompletionTelemetrySent("session-123");

    await expect(
      sendCompletionTelemetryIfNeeded(makeState(), { requirePersistenceAck: true }),
    ).resolves.toBe(true);

    expect(sendBeacon).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns true when completion telemetry was already delivered", async () => {
    markCompletionTelemetrySent("session-123");
    await expect(sendCompletionTelemetryIfNeeded(makeState())).resolves.toBe(true);
  });
});
