import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGameStore } from "@/stores/gameStore";
import type { PlayerScenario } from "@shared/types/game";
import { useChat } from "./useChat";

const originalFetch = globalThis.fetch;

function createStreamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  let index = 0;

  return {
    ok: true,
    body: {
      getReader: () => ({
        read: async () => {
          if (index >= chunks.length) {
            return { done: true, value: undefined };
          }

          const value = encoder.encode(chunks[index]);
          index += 1;
          return { done: false, value };
        },
      }),
    },
  } as Response;
}

describe("useChat streaming", () => {
  beforeEach(() => {
    useGameStore.getState().resetGame();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalFetch === undefined) {
      Reflect.deleteProperty(globalThis, "fetch");
      return;
    }

    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: originalFetch,
    });
  });

  it("ends the game on the backend's session-limit frame and shows its closing message", async () => {
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: vi.fn().mockResolvedValue(
        createStreamResponse([
          'data: {"text":"Session limit reached: this Easy investigation is over."}\n\n',
          'data: {"sessionLimitReached":true,"aiTurnCap":40}\n\n',
          "data: [DONE]\n\n",
        ]),
      ),
    });

    const { result } = renderHook(() => useChat());

    await act(async () => {
      await result.current.sendMessage("One more question");
    });

    const state = useGameStore.getState();
    expect(state.messages[1]?.content).toBe(
      "Session limit reached: this Easy investigation is over.",
    );
    expect(state.status).toBe("completed");
  });

  it("keeps a reply of a game the player left out of the next one", async () => {
    const cancel = vi.fn();
    const late = new TextEncoder().encode(
      'data: {"text":"Late answer [SCORE:safety:+5:late] [RESOLVED]"}\n\ndata: [DONE]\n\n',
    );
    let release: (chunk: { done: boolean; value: Uint8Array }) => void = () => {};
    const read = vi.fn(() => new Promise((resolve) => { release = resolve; }));
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: vi.fn().mockResolvedValue({ ok: true, body: { getReader: () => ({ read, cancel }) } }),
    });
    const store = useGameStore.getState();
    const scenario = { id: "s", platform: "openshift", title: "One" } as PlayerScenario;
    store.startGame(scenario, "first-game");
    const { result } = renderHook(() => useChat());

    await act(async () => {
      const reply = result.current.sendMessage("Question in the first game");
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      store.startGame(scenario, "second-game");
      store.addMessage({ id: "a", role: "assistant", content: "New game", timestamp: 1 });
      store.setStreaming(true);
      release({ done: false, value: late });
      await reply;
    });

    const state = useGameStore.getState();
    expect(state).toMatchObject({ status: "playing", scoringEvents: [], isStreaming: true });
    expect(state.messages.map(({ content }) => content)).toEqual(["New game"]);
    expect(cancel).toHaveBeenCalled();
  });

  it.each([
    ["connection", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["timeout", () => Promise.resolve(new Response("{}", { status: 504 }))],
    ["rate_limited", () => Promise.resolve(new Response("{}", { status: 429 }))],
    ["server", () => Promise.resolve(new Response("{}", { status: 500 }))],
    ["cut_off", () => Promise.resolve(createStreamResponse(['data: {"text":"Half"}\n\n']))],
  ])("counts every failed reply, retries included, and keeps the last kind: %s", async (kind, answer) => {
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: vi.fn(answer) });
    const { result } = renderHook(() => useChat());

    await act(async () => {
      await result.current.sendMessage("Is anyone there?");
    });
    await act(async () => {
      await result.current.sendMessage("Is anyone there?", { retry: true });
    });

    expect(useGameStore.getState()).toMatchObject({ failedReplies: 2, lastReplyFailure: kind });
    useGameStore.getState().startGame({ id: "s", platform: "openshift", title: "Next" } as PlayerScenario, "next");
    expect(useGameStore.getState()).toMatchObject({ failedReplies: 0, lastReplyFailure: null });
  });

  it("reassembles SSE events split across chunk boundaries", async () => {
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: vi.fn().mockResolvedValue(
        createStreamResponse([
          'data: {"text":"Hello ',
          'world [PHASE:context] [SCORE:efficiency:+2:Fast] [RESOLVED]"}\n\n',
          "data: [DONE]\n\n",
        ]),
      ),
    });

    const { result } = renderHook(() => useChat());

    await act(async () => {
      await result.current.sendMessage("Investigate the alert");
    });

    const state = useGameStore.getState();
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1]?.content).toBe(
      "Hello world [PHASE:context] [SCORE:efficiency:+2:Fast] [RESOLVED]",
    );
    expect(state.currentPhase).toBe("context");
    expect(state.scoringEvents).toHaveLength(1);
    expect(state.scoringEvents[0]).toMatchObject({
      type: "bonus",
      dimension: "efficiency",
      points: 2,
      reason: "Fast",
    });
    expect(state.score.total).toBe(2);
    expect(state.status).toBe("completed");
    expect(state.isStreaming).toBe(false);
  });

  it.each([
    ["gives the next command", "Test it first:\n```oc\noc get pods\n```\nThis shows the pods.", false],
    ["asks a question", "Good read. Which **alert** came first?", false],
    ["confirms the fix", "The fix is in place. See [the docs](https://docs.example.com/?q=1).", true],
  ])("with nothing changed, a [RESOLVED] reply that %s ends the game: %s", async (_what, text, ends) => {
    const feedback = { phase: "facts", scores: [], resolved: true };
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: vi.fn().mockResolvedValue(
        createStreamResponse([
          `data: ${JSON.stringify({ text: `${text}\n[RESOLVED]` })}\n\n`,
          `data: ${JSON.stringify({ feedback })}\n\n`,
          "data: [DONE]\n\n",
        ]),
      ),
    });
    const { result } = renderHook(() => useChat());
    await act(async () => {
      await result.current.sendMessage("It is the DNS");
    });

    const { status, messages } = useGameStore.getState();
    expect(status === "completed").toBe(ends);
    expect(messages[1]?.content).toBe(ends ? `${text}\n[RESOLVED]` : text);
    expect(messages[1]?.feedback?.resolved).toBe(ends);
  });

  describe("turn_feedback frames", () => {
    const feedback = {
      phase: "facts",
      scores: [
        { dimension: "safety", points: 3, reason: "Dashboard first" },
        { dimension: "efficiency", points: -1, reason: "Skipped ahead" },
      ],
      resolved: false,
    };

    function stubFetch(...responses: string[][]) {
      const fetchMock = vi.fn();
      for (const chunks of responses) {
        fetchMock.mockResolvedValueOnce(createStreamResponse(chunks));
      }
      Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });
      return fetchMock;
    }

    it("records the call's scores once, ignoring inline markers in the same reply", async () => {
      stubFetch([
        'data: {"text":"Nice. [PHASE:context] [SCORE:accuracy:+5:inline copy]"}\n\n',
        `data: ${JSON.stringify({ feedback })}\n\n`,
        "data: [DONE]\n\n",
      ]);

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await result.current.sendMessage("I checked the dashboard first");
      });

      const state = useGameStore.getState();
      expect(state.scoringEvents).toHaveLength(2);
      expect(state.scoringEvents).toMatchObject([
        { type: "bonus", dimension: "safety", points: 3, reason: "Dashboard first" },
        { type: "penalty", dimension: "efficiency", points: 1, reason: "Skipped ahead" },
      ]);
      // Each dimension floors at 0, so the -1 efficiency costs nothing yet.
      expect(state.score.total).toBe(3);
      expect(state.currentPhase).toBe("facts");
      expect(state.messages[1]?.feedback).toEqual(feedback);
      expect(state.status).not.toBe("completed");
    });

    it("sends the kept call back with the reply as history", async () => {
      const fetchMock = stubFetch(
        ['data: {"text":"Nice."}\n\n', `data: ${JSON.stringify({ feedback })}\n\n`, "data: [DONE]\n\n"],
        ['data: {"text":"Next."}\n\n', "data: [DONE]\n\n"],
      );

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await result.current.sendMessage("first");
      });
      await act(async () => {
        await result.current.sendMessage("second");
      });

      const body = JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body));
      expect(body.messages).toEqual([
        { role: "user", content: "first" },
        { role: "assistant", content: "Nice.", feedback },
        { role: "user", content: "second" },
      ]);
      // The second reply had no call and no markers: no score, no feedback.
      const state = useGameStore.getState();
      expect(state.scoringEvents).toHaveLength(2);
      expect(state.messages[3]?.feedback).toBeUndefined();
    });

    it("skips an empty feedback frame instead of latching it", async () => {
      stubFetch([
        'data: {"text":"Nice."}\n\n',
        'data: {"feedback":{}}\n\n',
        `data: ${JSON.stringify({ feedback })}\n\n`,
        "data: [DONE]\n\n",
      ]);

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await result.current.sendMessage("hello");
      });

      const state = useGameStore.getState();
      expect(state.scoringEvents).toHaveLength(2);
      expect(state.messages[1]?.feedback).toEqual(feedback);
    });

    it("applies only the first feedback frame of a reply", async () => {
      stubFetch([
        'data: {"text":"Nice."}\n\n',
        `data: ${JSON.stringify({ feedback })}\n\n`,
        `data: ${JSON.stringify({ feedback: { phase: "action", scores: [{ dimension: "accuracy", points: 5, reason: "dup" }] } })}\n\n`,
        "data: [DONE]\n\n",
      ]);

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await result.current.sendMessage("hello");
      });

      const state = useGameStore.getState();
      expect(state.scoringEvents).toHaveLength(2);
      expect(state.currentPhase).toBe("facts");
    });

    it("falls back to inline markers when the frame fails validation", async () => {
      stubFetch([
        'data: {"text":"Nice. [SCORE:documentation:+2:Key facts]"}\n\n',
        `data: ${JSON.stringify({ feedback: { scores: [{ dimension: "luck", points: 9 }] } })}\n\n`,
        "data: [DONE]\n\n",
      ]);

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await result.current.sendMessage("hello");
      });

      const state = useGameStore.getState();
      expect(state.scoringEvents).toMatchObject([
        { type: "bonus", dimension: "documentation", points: 2, reason: "Key facts" },
      ]);
    });

    it("ends the game when the call reports the scenario resolved", async () => {
      stubFetch([
        'data: {"text":"Well done."}\n\n',
        `data: ${JSON.stringify({ feedback: { ...feedback, resolved: true } })}\n\n`,
        "data: [DONE]\n\n",
      ]);

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await result.current.sendMessage("Recreated the machine");
      });

      expect(useGameStore.getState().status).toBe("completed");
    });

    it("rewards resolving with few distinct commands", async () => {
      useGameStore.getState().addTerminalEntry({
        id: "e", command: "oc get machines -A", output: "", timestamp: 0, exitCode: 0, type: "oc",
      });
      useGameStore.getState().addTerminalEntry({
        id: "f", command: "oc delete machine m-2 -n openshift-machine-api", output: "", timestamp: 1, exitCode: 0, type: "oc",
      });
      stubFetch([
        'data: {"text":"Well done."}\n\n',
        `data: ${JSON.stringify({ feedback: { ...feedback, resolved: true } })}\n\n`,
        "data: [DONE]\n\n",
      ]);

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await result.current.sendMessage("Recreated the machine");
      });

      expect(useGameStore.getState().scoringEvents).toContainEqual(
        expect.objectContaining({ dimension: "efficiency", points: 15, reason: expect.stringContaining("Resolved with 2 commands") }),
      );
    });

    it("pays the resolution bonuses once, even if a later reply resolves again", async () => {
      useGameStore.getState().addTerminalEntry({
        id: "f", command: "oc delete machine m-2 -n openshift-machine-api", output: "", timestamp: 1, exitCode: 0, type: "oc",
      });
      const resolved = [
        'data: {"text":"Well done."}\n\n',
        `data: ${JSON.stringify({ feedback: { ...feedback, resolved: true } })}\n\n`,
        "data: [DONE]\n\n",
      ];
      stubFetch(resolved, resolved);

      const { result } = renderHook(() => useChat());
      for (const message of ["Recreated the machine", "And again"]) {
        await act(async () => {
          await result.current.sendMessage(message);
        });
      }

      const paid = useGameStore.getState().scoringEvents.filter(({ reason }) => reason === "Found the cause and fixed it");
      expect(paid).toHaveLength(1);
    });

    it("gives no efficiency bonus when the terminal only read state", async () => {
      useGameStore.getState().addTerminalEntry({
        id: "e", command: "oc get machines -A", output: "", timestamp: 0, exitCode: 0, type: "oc",
      });
      stubFetch([
        'data: {"text":"Well done."}\n\n',
        `data: ${JSON.stringify({ feedback: { ...feedback, resolved: true } })}\n\n`,
        "data: [DONE]\n\n",
      ]);

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await result.current.sendMessage("Recreated the machine");
      });

      expect(useGameStore.getState().scoringEvents).not.toContainEqual(
        expect.objectContaining({ dimension: "efficiency", type: "bonus" }),
      );
      expect(useGameStore.getState().status).toBe("completed");
    });

    it("commits nothing, and offers a retry, when the stream closes before [DONE]", async () => {
      stubFetch([
        'data: {"text":"Well done."}\n\n',
        `data: ${JSON.stringify({ feedback: { ...feedback, resolved: true } })}\n\n`,
      ]);

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await result.current.sendMessage("Recreated the machine");
      });

      const state = useGameStore.getState();
      expect(state.scoringEvents).toHaveLength(0);
      expect(state.status).not.toBe("completed");
      expect(state.messages[1]?.feedback).toBeUndefined();
      expect(state.messages[1]?.content).toContain("cut off");
      expect(result.current.canRetryLastMessage).toBe(true);
    });

    it("records nothing when the stream fails after the frame", async () => {
      stubFetch([
        'data: {"text":"Nice."}\n\n',
        `data: ${JSON.stringify({ feedback })}\n\n`,
        'data: {"error":"Chat stream failed"}\n\n',
      ]);

      const { result } = renderHook(() => useChat());
      await act(async () => {
        await result.current.sendMessage("hello");
      });

      const state = useGameStore.getState();
      expect(result.current.canRetryLastMessage).toBe(true);
      expect(state.scoringEvents).toHaveLength(0);
      expect(state.messages[1]?.feedback).toBeUndefined();
    });
  });

  it("surfaces malformed SSE payloads as chat errors", async () => {
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: vi.fn().mockResolvedValue(
        createStreamResponse([
          'data: {"text":"Hello"}\n\n',
          'data: {"text":not-json}\n\n',
        ]),
      ),
    });

    const { result } = renderHook(() => useChat());

    await act(async () => {
      await result.current.sendMessage("Investigate the alert");
    });

    const state = useGameStore.getState();
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1]?.content).toContain("Error:");
    expect(state.messages[1]?.content).toContain("Please try again.");
    expect(state.isStreaming).toBe(false);
  });
});
