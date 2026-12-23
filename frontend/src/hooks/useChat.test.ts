import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTOR_REF_HEADER,
  GAME_SESSION_REF_HEADER,
  REQUEST_ID_HEADER,
} from "@shared/telemetry/constants";
import type { Scenario } from "@shared/types/game";
import { CHAT_MESSAGE_TOO_LONG_ERROR, MAX_CHAT_REQUEST_BYTES } from "@shared/types/chat";
import { useGameStore } from "@/stores/gameStore";
import { buildTelemetryHeaders } from "@/lib/telemetry/request-context";
import { captureFrontendError } from "@/lib/telemetry/capture";
import { useChat } from "./useChat";

vi.mock("@/lib/telemetry/request-context", () => ({
  buildTelemetryHeaders: vi.fn(),
}));

vi.mock("@/lib/telemetry/capture", () => ({
  captureFrontendError: vi.fn(),
}));

const storage = new Map<string, string>();

const localStorageMock: Storage = {
  getItem(key: string) {
    return storage.get(key) ?? null;
  },
  setItem(key: string, value: string) {
    storage.set(key, value);
  },
  removeItem(key: string) {
    storage.delete(key);
  },
  clear() {
    storage.clear();
  },
  key(index: number) {
    return [...storage.keys()][index] ?? null;
  },
  get length() {
    return storage.size;
  },
};

function createScenario(): Scenario {
  return {
    id: "scenario-1",
    platform: "openshift",
    title: "Test scenario",
    difficulty: "easy",
    description: "Test description",
    incidentTicket: {
      id: "INC-1",
      severity: "Sev2",
      title: "Broken cluster",
      description: "Test incident",
      customerImpact: "Users impacted",
      reportedTime: "2026-05-08T12:00:00Z",
      clusterName: "cluster-a",
      region: "westeurope",
    },
    clusterContext: {
      name: "cluster-a",
      version: "4.18",
      region: "westeurope",
      nodeCount: 3,
      status: "Degraded",
      recentEvents: [],
      alerts: [],
      upgradeHistory: [],
    },
  };
}

describe("useChat", () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: localStorageMock,
      writable: true,
      configurable: true,
    });
    localStorageMock.clear();
    useGameStore.getState().resetGame();
    vi.restoreAllMocks();
    vi.mocked(buildTelemetryHeaders).mockResolvedValue({
      [REQUEST_ID_HEADER]: "req-123",
      [ACTOR_REF_HEADER]: "actor-123",
      [GAME_SESSION_REF_HEADER]: "gsr-123",
    });
  });

  it("captures safe telemetry when the chat request fails", async () => {
    const networkError = new Error("network down");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(networkError));

    useGameStore.getState().startGame(createScenario(), "session-raw-token");

    const { result } = renderHook(() => useChat());

    await act(async () => {
      await result.current.sendMessage("check the cluster");
    });

    expect(captureFrontendError).toHaveBeenCalledWith(networkError, {
      feature: "chat",
      phase: "reading",
      difficulty: "easy",
      platform: "openshift",
      requestId: "req-123",
      actorRef: "actor-123",
      gameSessionRef: "gsr-123",
    });
    expect(useGameStore.getState().messages.at(-1)?.content).toBe(
      "Error: network down. Please try again.",
    );
  });

  function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...headers },
    });
  }

  function sseResponse(text: string) {
    return new Response(`data: ${JSON.stringify({ text })}\n\ndata: [DONE]\n\n`, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  }

  function requestMessages(fetchMock: ReturnType<typeof vi.fn>, call: number) {
    return JSON.parse(String((fetchMock.mock.calls[call] as [string, RequestInit])[1].body)).messages;
  }

  it.each([
    [
      "413",
      jsonResponse(413, { error: "JSON payload too large" }),
      "This conversation has grown too large to send. Please start a new incident.",
    ],
    [
      "400 for length",
      jsonResponse(400, { error: CHAT_MESSAGE_TOO_LONG_ERROR }),
      CHAT_MESSAGE_TOO_LONG_ERROR,
    ],
  ])("explains a %s refusal and leaves that turn out of the next request", async (_label, refusal, shown) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(refusal)
      .mockResolvedValueOnce(sseResponse("Back on track."));
    vi.stubGlobal("fetch", fetchMock);
    useGameStore.getState().startGame(createScenario(), "session-raw-token");
    const { result } = renderHook(() => useChat());

    await act(async () => {
      await result.current.sendMessage("a very long paste");
    });
    expect(useGameStore.getState().messages.map((m) => [m.content, m.failed])).toEqual([
      ["a very long paste", true],
      [shown, true],
    ]);
    expect(result.current.canRetryLastMessage).toBe(false);

    await act(async () => {
      await result.current.sendMessage("a short question");
    });
    expect(requestMessages(fetchMock, 1)).toEqual([{ role: "user", content: "a short question" }]);
    expect(useGameStore.getState().messages.at(-1)?.content).toBe("Back on track.");
  });

  it("offers a retry on 429 with the wait Retry-After asks for, and clears the failure on success", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        jsonResponse(
          429,
          { error: "Too many requests. Please slow down and try again in a moment." },
          { "Retry-After": "30" },
        ),
      )
      .mockResolvedValueOnce(sseResponse("Here you go."));
    vi.stubGlobal("fetch", fetchMock);
    useGameStore.getState().startGame(createScenario(), "session-raw-token");
    const { result } = renderHook(() => useChat());

    await act(async () => {
      await result.current.sendMessage("check the nodes");
    });
    expect(useGameStore.getState().messages.at(-1)?.content).toBe(
      "Too many requests. Please slow down and try again in a moment. You can retry in 30 seconds.",
    );
    expect(result.current.canRetryLastMessage).toBe(true);

    await act(async () => {
      result.current.retryLastMessage();
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(useGameStore.getState().messages.at(-1)?.content).toBe("Here you go."),
    );
    expect(requestMessages(fetchMock, 1)).toEqual([{ role: "user", content: "check the nodes" }]);
    expect(useGameStore.getState().messages.map((m) => m.failed)).toEqual([false, false]);
  });

  it("leaves an earlier refused turn out of a retried turn's history", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sseResponse("Welcome."))
      .mockResolvedValueOnce(jsonResponse(400, { error: CHAT_MESSAGE_TOO_LONG_ERROR }))
      .mockResolvedValueOnce(jsonResponse(429, { error: "Too many requests." }, { "Retry-After": "5" }))
      .mockResolvedValueOnce(sseResponse("Here you go."));
    vi.stubGlobal("fetch", fetchMock);
    useGameStore.getState().startGame(createScenario(), "session-raw-token");
    const { result } = renderHook(() => useChat());

    for (const text of ["hello", "refused turn", "throttled turn"]) {
      await act(async () => {
        await result.current.sendMessage(text);
      });
    }
    expect(result.current.canRetryLastMessage).toBe(true);

    await act(async () => {
      result.current.retryLastMessage();
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    await vi.waitFor(() =>
      expect(useGameStore.getState().messages.at(-1)?.content).toBe("Here you go."),
    );
    expect(requestMessages(fetchMock, 3)).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "Welcome." },
      { role: "user", content: "throttled turn" },
    ]);
  });

  it("quotes no wait and offers no retry for a 429 that lasts an hour or more", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(
          429,
          { error: "The shared AI budget for today is spent. Please try again tomorrow." },
          { "Retry-After": "40000" },
        ),
      ),
    );
    useGameStore.getState().startGame(createScenario(), "session-raw-token");
    const { result } = renderHook(() => useChat());

    await act(async () => {
      await result.current.sendMessage("check the nodes");
    });
    expect(useGameStore.getState().messages.at(-1)?.content).toBe(
      "The shared AI budget for today is spent. Please try again tomorrow.",
    );
    expect(result.current.canRetryLastMessage).toBe(false);
  });

  it("drops the oldest history, from a user message, to keep the request under the body limit", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse("ok"));
    vi.stubGlobal("fetch", fetchMock);
    useGameStore.getState().startGame(createScenario(), "session-raw-token");
    // Ten exchanges of about 30 KB each, the bulk in the user messages: the
    // byte cut lands on a short reply, which must not open the history.
    for (let i = 0; i < 10; i += 1) {
      for (const role of ["user", "assistant"] as const) {
        useGameStore.getState().addMessage({
          id: `${role}-${i}`,
          role,
          content: `${role} ${i} ${role === "user" ? "q".repeat(30_000) : "a"}`,
          timestamp: i,
        });
      }
    }
    const { result } = renderHook(() => useChat());

    await act(async () => {
      await result.current.sendMessage("next");
    });

    const body = String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body);
    const sent = JSON.parse(body).messages as Array<{ role: string; content: string }>;
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(MAX_CHAT_REQUEST_BYTES * 0.75);
    expect(sent.length).toBeLessThan(21);
    expect(sent[0].role).toBe("user");
    expect(sent[0].content.startsWith(`user ${10 - (sent.length - 1) / 2} `)).toBe(true);
    expect(sent.at(-2)).toEqual({ role: "assistant", content: "assistant 9 a" });
    expect(sent.at(-1)).toEqual({ role: "user", content: "next" });
  });

  it("leaves a failed turn out when the player sends something else instead of retrying", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sseResponse("Welcome."))
      .mockResolvedValueOnce(jsonResponse(504, { error: "Gateway Timeout" }))
      .mockResolvedValueOnce(sseResponse("Sure."));
    vi.stubGlobal("fetch", fetchMock);
    useGameStore.getState().startGame(createScenario(), "session-raw-token");
    const { result } = renderHook(() => useChat());

    for (const text of ["hello", "slow question", "different question"]) {
      await act(async () => {
        await result.current.sendMessage(text);
      });
    }

    expect(requestMessages(fetchMock, 2)).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "Welcome." },
      { role: "user", content: "different question" },
    ]);
    // The failed pair stays on screen.
    expect(useGameStore.getState().messages).toHaveLength(6);
  });

  it("falls back to a generic chat error when upstream message normalizes empty", async () => {
    const noisyError = new Error("...  !!!");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(noisyError));

    useGameStore.getState().startGame(createScenario(), "session-raw-token");

    const { result } = renderHook(() => useChat());

    await act(async () => {
      await result.current.sendMessage("check the cluster");
    });

    expect(useGameStore.getState().messages.at(-1)?.content).toBe(
      "Error: Something went wrong. Please try again.",
    );
  });
});
