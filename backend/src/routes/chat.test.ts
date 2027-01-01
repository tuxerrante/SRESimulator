import express from "express";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Scenario } from "../../../shared/types/game";

const mocks = vi.hoisted(() => ({
  captureBackendRouteError: vi.fn(),
  loadKnowledgeSections: vi.fn(),
  queryKnowledgeSections: vi.fn(),
  buildSystemPrompt: vi.fn(),
  getAiReadiness: vi.fn(),
  shouldDegradeOnQuotaExhausted: vi.fn(),
  generateMockChatResponse: vi.fn(),
  streamAiText: vi.fn(),
  compactHistory: vi.fn(),
  estimateTokens: vi.fn(),
  getSessionStore: vi.fn(),
  sessionGet: vi.fn(),
  reserveAiTurn: vi.fn(),
  releaseAiTurn: vi.fn(),
  touch: vi.fn(),
  chargeAiBudget: vi.fn(),
  reserveOptionalAiRequest: vi.fn(),
  generateAiToolCall: vi.fn(),
}));

// The two stubs are the seams this suite drives; everything else stays real.
// `rejectWithAiBudgetRefusal` in particular writes the refusal body the
// tests below read off the wire -- stubbing it would assert the route calls
// something, which is a weaker claim than the client getting a usable answer.
vi.mock("../lib/ai-budget", async () => {
  const actual = await vi.importActual<typeof import("../lib/ai-budget")>(
    "../lib/ai-budget",
  );
  return {
    ...actual,
    chargeAiBudget: mocks.chargeAiBudget,
    reserveOptionalAiRequest: mocks.reserveOptionalAiRequest,
  };
});

vi.mock("../lib/knowledge", () => ({
  loadKnowledgeSections: mocks.loadKnowledgeSections,
  queryKnowledgeSections: mocks.queryKnowledgeSections,
}));

vi.mock("../lib/prompts/system", () => ({
  buildSystemPrompt: mocks.buildSystemPrompt,
  TURN_NOTE: " (note)",
  FACT_CHECK_NOTE: " (check)",
  buildScoreRepairPrompt: () => "repair prompt",
}));

vi.mock("../lib/ai-config", () => ({
  getAiReadiness: mocks.getAiReadiness,
  shouldDegradeOnQuotaExhausted: mocks.shouldDegradeOnQuotaExhausted,
}));

vi.mock("../lib/mock-ai", async () => {
  const actual = await vi.importActual<typeof import("../lib/mock-ai")>("../lib/mock-ai");
  return {
    ...actual,
    generateMockChatResponse: mocks.generateMockChatResponse,
  };
});

vi.mock("../lib/ai-runtime", async () => {
  const actual = await vi.importActual<typeof import("../lib/ai-runtime")>("../lib/ai-runtime");
  return {
    ...actual,
    streamAiText: mocks.streamAiText,
    generateAiToolCall: mocks.generateAiToolCall,
  };
});

vi.mock("../lib/context-compactor", () => ({
  compactHistory: mocks.compactHistory,
  estimateTokens: mocks.estimateTokens,
}));

// Real by default; one test makes it throw.
vi.mock("../lib/openshift-state-render", async () => {
  const actual = await vi.importActual<typeof import("../lib/openshift-state-render")>(
    "../lib/openshift-state-render",
  );
  return { ...actual, describeOpenShiftState: vi.fn(actual.describeOpenShiftState) };
});

vi.mock("../lib/telemetry/capture", () => ({
  captureBackendRouteError: mocks.captureBackendRouteError,
}));

vi.mock("../lib/storage", () => ({
  getSessionStore: mocks.getSessionStore,
}));

import {
  AiQuotaExhaustedError,
  AiStreamCutOffEvent,
  AiReasoningRetryEvent,
  AiThrottledError,
  AiToolCallEvent,
} from "../lib/ai-runtime";
import { TURN_FEEDBACK_TOOL } from "../lib/turn-feedback-tool";
import { aiRateLimit } from "../lib/rate-limit";
import { describeOpenShiftState } from "../lib/openshift-state-render";
import { toPlayerScenario } from "../lib/player-scenario";
import { SESSION_EXPIRED_MESSAGE } from "../lib/session-limits";
import { chatRouter } from "./chat";
import { CHAT_MESSAGE_TOO_LONG_ERROR, MAX_CHAT_MESSAGE_CHARS } from "../../../shared/types/chat";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

async function withTimeout<T>(promise: Promise<T>, label: string, ms = 250): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface SseReaderState {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  decoder: TextDecoder;
  buffer: string;
}

function createSseReader(response: Response): SseReaderState {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Expected SSE response body");
  }

  return {
    reader,
    decoder: new TextDecoder(),
    buffer: "",
  };
}

async function readNextSseEvent(state: SseReaderState, label: string): Promise<string> {
  return withTimeout((async () => {
    while (true) {
      const boundary = state.buffer.indexOf("\n\n");
      if (boundary !== -1) {
        const event = state.buffer.slice(0, boundary + 2);
        state.buffer = state.buffer.slice(boundary + 2);
        return event;
      }

      const { done, value } = await state.reader.read();
      if (done) {
        throw new Error("SSE stream ended before next event");
      }

      state.buffer += state.decoder.decode(value, { stream: true });
    }
  })(), label);
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

async function withChatServer(
  run: (baseUrl: string) => Promise<void>,
  options: { budgetExhausted?: boolean; budgetStoreUnavailable?: boolean } = {},
): Promise<void> {
  const app = express();
  app.use(express.json());
  if (options.budgetStoreUnavailable) {
    mocks.chargeAiBudget.mockImplementation(async (res: express.Response) => {
      res.setHeader("x-sresim-ai-budget", "store-unavailable");
      return "unavailable";
    });
  }
  if (options.budgetExhausted) {
    mocks.chargeAiBudget.mockImplementation(async (res: express.Response) => {
      res.setHeader("x-sresim-ai-budget", "daily-exhausted");
      return "daily";
    });
  }
  app.use("/api/chat", chatRouter);

  const server = await new Promise<Server>((resolve) => {
    const listeningServer = app.listen(0, "127.0.0.1", () => resolve(listeningServer));
  });

  try {
    const { port } = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${port}/api/chat`);
  } finally {
    await close(server);
  }
}

/** The two frames that end the game with its score, and nothing after them but `[DONE]`. */
function endFrames(text: string): string {
  return [
    `data: ${JSON.stringify({ text })}\n\n`,
    'data: {"sessionLimitReached":true,"degradedReason":"quota_exhausted"}\n\n',
    "data: [DONE]\n\n",
  ].join("");
}

const DAY_SPENT_MESSAGE =
  "The shared AI budget for today is spent, so this investigation ends here with your score so far. The budget resets at midnight UTC.";

function defaultChatBody() {
  return {
    sessionToken: "session-123",
    messages: [{ role: "user", content: "hello" }],
    scenario: null,
    currentPhase: "reading",
  };
}

/**
 * The client-facing half of a refusal, asserted whole rather than field by
 * field.
 *
 * A bare `{ error }` 429 here is indistinguishable from the per-identity
 * limiter's 429, whose advice is "retry in a moment" -- against a cap that
 * only clears at midnight UTC. The fields below are what let a client tell
 * the two apart and wait the right amount of time, and the header is what
 * lets the frontend react without parsing a body.
 */
/**
 * The other refusal, which must not read as the first one.
 *
 * A store outage spent nothing and observed nothing, so telling the client to
 * come back tomorrow would outlast a blip by most of a day. 503 plus a
 * one-minute `Retry-After` is the middleware's own answer to the same cause,
 * and the route has to match it.
 */
async function expectBudgetUnavailableRefusal(response: Response): Promise<void> {
  expect(response.status).toBe(503);
  expect(response.headers.get("x-sresim-ai-budget")).toBe("store-unavailable");

  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toMatchObject({
    error: "The shared AI budget cannot be checked right now. Please retry shortly.",
    code: "ai_budget_unavailable",
    retryAfterSeconds: 60,
    degraded: false,
  });
  expect(body).not.toHaveProperty("resetAt");
  expect(response.headers.get("retry-after")).toBe("60");
}

async function expectDailyBudgetRefusal(response: Response): Promise<void> {
  expect(response.status).toBe(429);
  expect(response.headers.get("x-sresim-ai-budget")).toBe("daily-exhausted");

  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toMatchObject({
    error: "The shared AI budget for today is spent. Please try again tomorrow.",
    code: "ai_budget_exhausted",
    scope: "daily",
    degraded: false,
  });

  const retryAfterSeconds = body.retryAfterSeconds;
  expect(typeof retryAfterSeconds).toBe("number");
  expect(retryAfterSeconds as number).toBeGreaterThan(0);
  expect(retryAfterSeconds as number).toBeLessThanOrEqual(86_400);
  expect(response.headers.get("retry-after")).toBe(String(retryAfterSeconds));

  // The daily scope is the UTC calendar day, so the reset is midnight UTC --
  // derived, because a route refusing the request may hold no window state.
  const resetAt = body.resetAt as string;
  expect(resetAt).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
  expect(Date.parse(resetAt)).toBeGreaterThan(Date.now());
}

describe("chatRouter", () => {
  beforeEach(() => {
    const sessionScenario = {
      id: "scenario_test_easy",
      platform: "openshift",
      title: "Test Scenario",
      difficulty: "easy",
      description: "Test scenario description",
      incidentTicket: {
        id: "IcM-TEST",
        severity: "Sev3",
        title: "Ticket title",
        description: "Ticket description",
        customerImpact: "Low",
        reportedTime: "2026-05-01T10:00:00.000Z",
        clusterName: "cluster-test",
        region: "eastus",
      },
      clusterContext: {
        name: "cluster-test",
        version: "4.19.0",
        region: "eastus",
        nodeCount: 3,
        status: "Degraded",
        recentEvents: [],
        alerts: [],
        upgradeHistory: [],
      },
    };

    vi.clearAllMocks();
    mocks.getAiReadiness.mockReturnValue({ ready: true, mockMode: false });
    mocks.shouldDegradeOnQuotaExhausted.mockReturnValue(true);
    mocks.chargeAiBudget.mockResolvedValue("ok");
    mocks.reserveAiTurn.mockResolvedValue("reserved");
    mocks.releaseAiTurn.mockResolvedValue(undefined);
    mocks.touch.mockResolvedValue(undefined);
    mocks.loadKnowledgeSections.mockResolvedValue([]);
    mocks.queryKnowledgeSections.mockReturnValue("");
    mocks.buildSystemPrompt.mockReturnValue("system prompt");
    mocks.estimateTokens.mockReturnValue(0);
    mocks.compactHistory.mockReturnValue({
      messages: [],
      compacted: false,
      compactedCount: 0,
      originalCount: 1,
      estimatedTokensBefore: 0,
      estimatedTokensAfter: 0,
    });
    mocks.getSessionStore.mockReturnValue({
      get: mocks.sessionGet,
      reserveAiTurn: mocks.reserveAiTurn,
      releaseAiTurn: mocks.releaseAiTurn,
      touch: mocks.touch,
    });
    mocks.sessionGet.mockResolvedValue({
      token: "session-123",
      platform: "openshift",
      difficulty: "easy",
      scenarioId: "scenario_test_easy",
      scenarioTitle: "Test Scenario",
      scenarioPayload: JSON.stringify(sessionScenario),
      startTime: Date.now(),
      used: false,
      trafficSource: "player",
      identityKind: "anonymous",
      githubUserId: null,
      githubLogin: null,
      anonymousClaimKey: null,
      persistentScoreEligible: false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("streams separate Azure text chunks to SSE clients before the AI stream finishes", async () => {
    const allowSecondChunk = createDeferred<void>();
    let streamCompleted = false;

    mocks.streamAiText.mockImplementation(async function* () {
      yield "Hello";
      await allowSecondChunk.promise;
      yield " world";
      streamCompleted = true;
    });

    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");

      const sse = createSseReader(response);
      const firstEvent = await readNextSseEvent(sse, "first SSE chunk");

      expect(firstEvent).toBe(`data: ${JSON.stringify({ text: "Hello" })}\n\n`);
      expect(streamCompleted).toBe(false);

      allowSecondChunk.resolve();

      const secondEvent = await readNextSseEvent(sse, "second SSE chunk");
      // No marker in the reply, so the route restates the current phase.
      const phaseEvent = await readNextSseEvent(sse, "phase fallback before DONE SSE chunk");
      const doneEvent = await readNextSseEvent(sse, "DONE SSE chunk");
      expect(phaseEvent).toBe(`data: ${JSON.stringify({ text: "\n[PHASE:reading]" })}\n\n`);

      expect(secondEvent).toBe(`data: ${JSON.stringify({ text: " world" })}\n\n`);
      expect(doneEvent).toBe("data: [DONE]\n\n");
    });
  });

  it("preserves reasoning retry signaling between Azure SSE text chunks", async () => {
    mocks.streamAiText.mockImplementation(async function* () {
      yield "Thinking";
      yield new AiReasoningRetryEvent();
      yield "Recovered";
      yield " output";
    });

    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });

      expect(response.status).toBe(200);

      const sse = createSseReader(response);
      const firstEvent = await readNextSseEvent(sse, "first SSE event");
      const retryEvent = await readNextSseEvent(sse, "reasoning SSE event");
      const thirdEvent = await readNextSseEvent(sse, "third SSE event");
      const fourthEvent = await readNextSseEvent(sse, "fourth SSE event");
      // No marker in the reply, so the route restates the current phase.
      const phaseEvent = await readNextSseEvent(sse, "phase fallback before DONE SSE event");
      const doneEvent = await readNextSseEvent(sse, "DONE SSE event");
      expect(phaseEvent).toBe(`data: ${JSON.stringify({ text: "\n[PHASE:reading]" })}\n\n`);

      expect(firstEvent).toBe(`data: ${JSON.stringify({ text: "Thinking" })}\n\n`);
      expect(retryEvent).toBe(`data: ${JSON.stringify({ reasoning: true })}\n\n`);
      expect(thirdEvent).toBe(`data: ${JSON.stringify({ text: "Recovered" })}\n\n`);
      expect(fourthEvent).toBe(`data: ${JSON.stringify({ text: " output" })}\n\n`);
      expect(doneEvent).toBe("data: [DONE]\n\n");
    });
  });

  describe("phase marker fallback", () => {
    async function streamBody(chunks: string[], currentPhase = "context"): Promise<string> {
      mocks.streamAiText.mockImplementation(async function* () {
        yield* chunks;
      });
      let body = "";
      await withChatServer(async (url) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...defaultChatBody(), currentPhase }),
        });
        expect(response.status).toBe(200);
        body = await response.text();
      });
      return body;
    }

    it("restates the current phase before [DONE] when the reply has no marker", async () => {
      const body = await streamBody(["Good catch. ", "What does the Dashboard show?"]);
      expect(body.endsWith(
        `data: ${JSON.stringify({ text: "\n[PHASE:context]" })}\n\ndata: [DONE]\n\n`,
      )).toBe(true);
    });

    it("appends nothing when the reply carries a marker", async () => {
      const body = await streamBody(["Nice.\n\n", "[PHASE:facts]\n[SCORE:safety:+3:Dashboards first]"]);
      expect(body).not.toContain("[PHASE:context]");
      expect(body.endsWith(
        `data: ${JSON.stringify({ text: "[PHASE:facts]\n[SCORE:safety:+3:Dashboards first]" })}\n\ndata: [DONE]\n\n`,
      )).toBe(true);
    });

    it("detects a marker split across streamed chunks", async () => {
      const body = await streamBody(["Look at the machines.\n[PHA", "SE:fa", "cts]"]);
      expect(body).not.toContain("[PHASE:context]");
    });

    it("marks a code-only reply without touching it", async () => {
      const code = "```oc\noc get machines -n openshift-machine-api\n```";
      const body = await streamBody([code], "facts");
      expect(body).toContain(`data: ${JSON.stringify({ text: code })}\n\n`);
      expect(body).toContain(`data: ${JSON.stringify({ text: "\n[PHASE:facts]" })}\n\n`);
    });

    it("rejects an invalid phase before any stream, so no marker is invented", async () => {
      await withChatServer(async (url) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...defaultChatBody(), currentPhase: "bogus" }),
        });
        expect(response.status).toBe(400);
      });
      expect(mocks.streamAiText).not.toHaveBeenCalled();
    });
  });

  describe("turn_feedback tool", () => {
    const VALID_ARGS = JSON.stringify({
      phase: "context",
      scores: [{ dimension: "documentation", points: 3, reason: "Spotted the key facts" }],
      resolved: false,
    });
    const originalMode = process.env.AI_TURN_FEEDBACK;

    beforeEach(() => {
      mocks.getAiReadiness.mockReturnValue({ ready: true, mockMode: false, provider: "openrouter" });
      process.env.AI_TURN_FEEDBACK = "tool";
    });

    afterEach(() => {
      if (originalMode === undefined) delete process.env.AI_TURN_FEEDBACK;
      else process.env.AI_TURN_FEEDBACK = originalMode;
    });

    async function streamBody(
      chunks: Array<string | AiToolCallEvent>,
      body: Record<string, unknown> = {},
    ): Promise<string> {
      mocks.streamAiText.mockImplementation(async function* () {
        yield* chunks;
      });
      let raw = "";
      await withChatServer(async (url) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...defaultChatBody(), ...body }),
        });
        expect(response.status).toBe(200);
        raw = await response.text();
      });
      return raw;
    }

    const feedbackFrames = (raw: string) =>
      raw.split("\n\n").filter((frame) => frame.startsWith('data: {"feedback"'));

    it("offers the tool, asks the prompt for it and sends one feedback frame from a valid call", async () => {
      const raw = await streamBody(["Good catch.", new AiToolCallEvent("turn_feedback", VALID_ARGS)]);

      expect(mocks.streamAiText.mock.calls[0][0].tools).toEqual([TURN_FEEDBACK_TOOL]);
      expect(mocks.buildSystemPrompt.mock.calls[0][4]).toBe("tool");
      expect(feedbackFrames(raw)).toEqual([`data: ${JSON.stringify({ feedback: JSON.parse(VALID_ARGS) })}`]);
      // The call carried the phase, so no fallback marker is added to the text.
      expect(raw).not.toContain("[PHASE:");
      expect(raw.endsWith("data: [DONE]\n\n")).toBe(true);
    });

    it("sends no feedback for invalid arguments, and falls back to the phase marker", async () => {
      const raw = await streamBody([
        "Good catch.",
        new AiToolCallEvent("turn_feedback", '{"phase":"context","scores":[{"dimension":"luck","points":3,"reason":"x"}]'),
      ]);

      expect(feedbackFrames(raw)).toEqual([]);
      expect(raw).toContain(`data: ${JSON.stringify({ text: "\n[PHASE:reading]" })}\n\n`);
    });

    it("does not let an empty call shut out a valid one after it", async () => {
      const raw = await streamBody([
        "Good catch.",
        new AiToolCallEvent("turn_feedback", "{}"),
        new AiToolCallEvent("turn_feedback", VALID_ARGS),
      ]);

      expect(feedbackFrames(raw)).toEqual([`data: ${JSON.stringify({ feedback: JSON.parse(VALID_ARGS) })}`]);
    });

    it("scores a reply once when the model calls the tool twice", async () => {
      const second = JSON.stringify({
        phase: "facts",
        scores: [{ dimension: "accuracy", points: 5, reason: "Again" }],
      });
      const raw = await streamBody([
        "Good catch.",
        new AiToolCallEvent("turn_feedback", VALID_ARGS),
        new AiToolCallEvent("turn_feedback", second),
      ]);

      expect(feedbackFrames(raw)).toHaveLength(1);
      expect(raw).not.toContain("Again");
    });

    it("replays kept, validated feedback into the model's history", async () => {
      const kept = JSON.parse(VALID_ARGS);
      await streamBody(["ok"], {
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: "Welcome.", feedback: kept },
          { role: "user", content: "next" },
          { role: "assistant", content: "Hmm.", feedback: { scores: [{ dimension: "safety", points: 99, reason: "x" }] } },
          { role: "user", content: "more" },
        ],
      });

      const history = mocks.compactHistory.mock.calls[0][0];
      expect(history[1]).toEqual({
        role: "assistant",
        content: "Welcome.",
        toolCall: { name: "turn_feedback", arguments: VALID_ARGS },
      });
      // An out-of-range score from the client is stripped, never replayed.
      expect(history[3]).toEqual({ role: "assistant", content: "Hmm." });
    });

    it.each([
      ["AI_TURN_FEEDBACK=markers", "openrouter", "markers"],
      ["a provider without tool calling", "vertex", "tool"],
    ])("keeps inline markers with %s", async (_label, provider, mode) => {
      mocks.getAiReadiness.mockReturnValue({ ready: true, mockMode: false, provider });
      process.env.AI_TURN_FEEDBACK = mode;

      await streamBody(["ok [PHASE:facts]"], {
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: "Welcome.", feedback: JSON.parse(VALID_ARGS) },
          { role: "user", content: "next" },
        ],
      });

      expect(mocks.streamAiText.mock.calls[0][0]).not.toHaveProperty("tools");
      expect(mocks.buildSystemPrompt.mock.calls[0][4]).toBe("markers");
      // Kept feedback goes back as the marker lines the reply text lacked.
      expect(mocks.compactHistory.mock.calls[0][0][1]).toEqual({
        role: "assistant",
        content: "Welcome.\n[PHASE:context]\n[SCORE:documentation:+3:Spotted the key facts]",
      });
    });
  });

  describe("hybrid turn feedback (the default with a tool-capable provider)", () => {
    const REPAIR_ARGS = JSON.stringify({
      phase: "theory",
      scores: [{ dimension: "safety", points: 3, reason: "Checked dashboards first" }],
      resolved: true,
    });
    const originalMode = process.env.AI_TURN_FEEDBACK;

    beforeEach(() => {
      mocks.getAiReadiness.mockReturnValue({ ready: true, mockMode: false, provider: "openrouter" });
      mocks.reserveOptionalAiRequest.mockResolvedValue(true);
      delete process.env.AI_TURN_FEEDBACK;
    });

    afterEach(() => {
      if (originalMode === undefined) delete process.env.AI_TURN_FEEDBACK;
      else process.env.AI_TURN_FEEDBACK = originalMode;
    });

    async function streamBody(chunks: string[]): Promise<string> {
      mocks.streamAiText.mockImplementation(async function* () {
        yield* chunks;
      });
      let raw = "";
      await withChatServer(async (url) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(defaultChatBody()),
        });
        expect(response.status).toBe(200);
        raw = await response.text();
      });
      return raw;
    }

    it("streams the markers prompt with no tool schema", async () => {
      await streamBody(["Nice. [PHASE:context]\n[SCORE:documentation:+2:Key facts]"]);

      expect(mocks.buildSystemPrompt.mock.calls[0][4]).toBe("hybrid");
      expect(mocks.streamAiText.mock.calls[0][0]).not.toHaveProperty("tools");
    });

    it("leaves a reply that carries a valid score alone: no repair call", async () => {
      const raw = await streamBody(["Nice. [PHASE:context]\n[SCORE:documentation:+2:Key facts]"]);

      expect(mocks.generateAiToolCall).not.toHaveBeenCalled();
      expect(mocks.reserveOptionalAiRequest).not.toHaveBeenCalled();
      expect(raw).not.toContain('"feedback"');
    });

    it("repairs a reply without a score with one forced turn_feedback call, before [DONE]", async () => {
      mocks.generateAiToolCall.mockResolvedValue(new AiToolCallEvent("turn_feedback", REPAIR_ARGS));

      const raw = await streamBody(["Good catch. ", "What does the Dashboard show?"]);

      expect(mocks.reserveOptionalAiRequest).toHaveBeenCalledTimes(1);
      expect(mocks.generateAiToolCall).toHaveBeenCalledTimes(1);
      const request = mocks.generateAiToolCall.mock.calls[0][0];
      expect(request.tools).toEqual([TURN_FEEDBACK_TOOL]);
      expect(request.toolChoice).toEqual({ name: "turn_feedback" });
      expect(request.singleAttempt).toBe(true);
      expect(request.signal).toBeInstanceOf(AbortSignal);
      expect(request.messages.at(-2)).toEqual({
        role: "assistant",
        content: "Good catch. What does the Dashboard show?",
      });
      expect(request.messages.at(-1).role).toBe("user");
      // Only the scores are taken: the phase and the resolution stay the
      // reply's own, so the phase fallback still restates the current phase.
      const frames = raw.split("\n\n");
      const feedbackAt = frames.indexOf(
        `data: ${JSON.stringify({ feedback: { scores: JSON.parse(REPAIR_ARGS).scores, resolved: false } })}`,
      );
      expect(feedbackAt).toBeGreaterThan(0);
      expect(frames.indexOf("data: [DONE]")).toBeGreaterThan(feedbackAt);
      expect(raw).toContain(`data: ${JSON.stringify({ text: "\n[PHASE:reading]" })}`);
    });

    it.each([
      ["the repair call fails", () => mocks.generateAiToolCall.mockRejectedValue(new Error("upstream 500"))],
      ["the model does not make the call", () => mocks.generateAiToolCall.mockResolvedValue(null)],
      [
        "the call's scores are invalid",
        () => mocks.generateAiToolCall.mockResolvedValue(
          new AiToolCallEvent("turn_feedback", '{"scores":[{"dimension":"luck","points":9,"reason":"x"}]}'),
        ),
      ],
    ])("leaves the turn unscored when %s", async (_label, arrange) => {
      arrange();

      const raw = await streamBody(["Good catch."]);

      expect(raw).not.toContain('"feedback"');
      expect(raw.endsWith("data: [DONE]\n\n")).toBe(true);
    });

    it("skips the repair when the budget or the viewer's share refuses it", async () => {
      mocks.reserveOptionalAiRequest.mockResolvedValue(false);

      const raw = await streamBody(["Good catch."]);

      expect(mocks.reserveOptionalAiRequest).toHaveBeenCalledWith({ viewerKey: expect.any(String) });
      expect(mocks.generateAiToolCall).not.toHaveBeenCalled();
      expect(raw).not.toContain('"feedback"');
    });
  });

  describe("solution guard", () => {
    const SECRET =
      "Someone rotated the backup key so the driver keeps a stale mount and no volume can attach";
    const LINE = "Hold on, I was about to give the answer away.";
    const REPAIR_ARGS = JSON.stringify({
      scores: [{ dimension: "safety", points: 3, reason: SECRET }],
    });

    beforeEach(async () => {
      const session = await mocks.sessionGet();
      const payload = { ...JSON.parse(session.scenarioPayload), description: SECRET };
      mocks.sessionGet.mockResolvedValue({ ...session, scenarioPayload: JSON.stringify(payload) });
      mocks.generateMockChatResponse.mockReturnValue("simulated mentor reply");
    });

    async function post(chunks: string[], failure?: Error, extra: object = {}) {
      const seen = { pulled: 0, returned: false };
      mocks.streamAiText.mockImplementation(async function* () {
        try {
          for (const chunk of chunks) {
            seen.pulled += 1;
            yield chunk;
          }
          if (failure) throw failure;
        } finally {
          seen.returned = true;
        }
      });
      let raw = "";
      await withChatServer(async (url) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...defaultChatBody(), ...extra }),
        });
        expect(response.status).toBe(200);
        raw = await response.text();
      });
      const frames = raw.split("\n\n").filter(Boolean).map((frame) => frame.slice("data: ".length));
      const text = frames
        .filter((frame) => frame.startsWith('{"text"'))
        .map((frame) => (JSON.parse(frame) as { text: string }).text)
        .join("");
      return { raw, frames, text, seen };
    }

    it("replaces a leak split across chunks, stops the provider and ends the reply cleanly", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const chunks = [...`Sure: ${SECRET}. `.match(/.{1,4}/g)!, "More ", "text"];

      const { frames, text, seen } = await post(chunks);

      expect(text.startsWith("\n\nHold on")).toBe(true);
      expect(text).toContain(LINE);
      expect(text).not.toMatch(/Someone|rotated|More/);
      expect(text.endsWith("\n[PHASE:reading]")).toBe(true);
      expect(frames[frames.length - 1]).toBe("[DONE]");
      expect(frames.filter((frame) => frame === "[DONE]")).toHaveLength(1);
      expect(frames.some((frame) => frame.includes('"error"'))).toBe(false);
      expect(seen.returned).toBe(true);
      expect(seen.pulled).toBeLessThan(chunks.length);
      expect(mocks.releaseAiTurn).not.toHaveBeenCalled();
      expect(mocks.captureBackendRouteError).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("hidden scenario description"));
      expect(JSON.stringify(warn.mock.calls)).not.toContain("rotated");
    });

    it("still repairs the score after a leak, from the text that was sent, with a clean reason", async () => {
      mocks.getAiReadiness.mockReturnValue({ ready: true, mockMode: false, provider: "openrouter" });
      mocks.reserveOptionalAiRequest.mockResolvedValue(true);
      mocks.generateAiToolCall.mockResolvedValue(new AiToolCallEvent("turn_feedback", REPAIR_ARGS));

      const { raw, frames } = await post([`Sure: ${SECRET} `]);

      const request = mocks.generateAiToolCall.mock.calls[0][0];
      expect(request.signal.aborted).toBe(false);
      expect(request.messages.at(-2).content).toContain(LINE);
      expect(JSON.stringify(request.messages)).not.toContain("rotated");
      expect(frames.some((frame) => frame.startsWith('{"feedback"') && frame.includes('"points":3'))).toBe(true);
      expect(raw).not.toContain("rotated");
    });

    it("lets the coach confirm the cause in a dozen words of it, once a change worked", async () => {
      const words = SECRET.split(" ");
      const part = `Confirmed: ${words.slice(0, 12).join(" ")}.`;
      const change = { command: "oc delete pod web-1", output: 'pod "web-1" deleted', type: "oc", exitCode: 0 };
      for (const [entry, passes] of [
        [change, true],
        [{ ...change, command: "oc debug node/w-1 -- chroot /host systemctl restart kubelet" }, true],
        [{ ...change, exitCode: 1 }, false],
        [{ ...change, command: "oc get pods" }, false],
      ] as const) {
        const { text } = await post([part], undefined, { commandHistory: [entry] });
        expect(text.includes(LINE)).toBe(!passes);
      }
      const { text } = await post([part], undefined, {
        messages: [
          { role: "user", content: "Any news from the storage team?" },
          { role: "assistant", content: "They put the old key back.\n[CHANGED:backup key restored]" },
          { role: "user", content: "So the key was the cause." },
        ],
      });
      expect(text).toContain(part);
    });

    it("lets the coach quote what the player's terminal already shows", async () => {
      const entry = { command: "oc get events", type: "oc", exitCode: 0 };
      for (const shown of [{ output: SECRET }, { output: "NAME", watchRows: [SECRET] }]) {
        const { text } = await post([`You saw: ${SECRET}.`], undefined, { commandHistory: [{ ...entry, ...shown }] });
        expect(text).toContain(SECRET);
        expect(text).not.toContain(LINE);
      }
    });

    it("sends held words when the reply ends or the stream fails", async () => {
      expect((await post(["Ask ", "someone"])).text).toBe("Ask someone\n[PHASE:reading]");

      const failed = await post(["Ask ", "someone"], new Error("upstream broke"));
      expect(failed.text).toBe("Ask someone");
      expect(failed.frames[failed.frames.length - 1]).toContain("Chat stream failed");

      const spent = await post(["Someone"], new AiQuotaExhaustedError("daily", "spent"));
      expect(spent.text).toBe(`Someone\n\n${DAY_SPENT_MESSAGE}`);
      expect(spent.frames[spent.frames.length - 1]).toBe("[DONE]");
    });
  });

  describe("message limits", () => {
    async function post(messages: unknown[], extra: object = {}): Promise<Response> {
      let response!: Response;
      await withChatServer(async (url) => {
        response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...defaultChatBody(), messages, ...extra }),
        });
        await response.clone().text();
      });
      return response;
    }

    beforeEach(() => {
      mocks.streamAiText.mockImplementation(async function* () {
        yield "ok";
      });
    });

    it("adds the note about people outside the chat to the last message only", async () => {
      const messages = [
        { role: "user", content: "I asked the owner" },
        { role: "assistant", content: "Wait for them." },
        { role: "user", content: "Any news?" },
      ];
      mocks.compactHistory.mockReturnValue({ compacted: false, messages });
      await post(messages);
      const sent = mocks.streamAiText.mock.calls[0][0].messages as { content: string }[];
      expect(sent.map(({ content }) => content)).toEqual(["I asked the owner", "Wait for them.", "Any news? (note) (check)"]);
    });

    it.each([
      ["the player ran", { commandHistory: [{ command: "oc delete pod web-0", output: "deleted", type: "oc", exitCode: 0 }] }, "Done."],
      ["somebody else made", {}, "Done. [CHANGED:the proxy allows the registry]"],
      ["is no longer among the last commands", { changed: true }, "Done."],
    ])("stops checking facts after a change that %s, so the coach can close", async (_who, extra, reply) => {
      const messages = [
        { role: "user", content: "fix it" },
        { role: "assistant", content: reply },
        { role: "user", content: "It works" },
      ];
      mocks.compactHistory.mockReturnValue({ compacted: false, messages });
      await post(messages, extra);
      const sent = mocks.streamAiText.mock.calls[0][0].messages as { content: string }[];
      expect(sent[sent.length - 1].content).toBe("It works (note)");
    });

    it.each([
      ["empty", [{ role: "user", content: "   " }], "Chat message is empty"],
      ["missing", [{ role: "assistant", content: "Welcome." }], "Chat message is empty"],
      [
        "over the limit",
        [{ role: "user", content: "x".repeat(MAX_CHAT_MESSAGE_CHARS + 1) }],
        CHAT_MESSAGE_TOO_LONG_ERROR,
      ],
      [
        "over the limit after a short one",
        [
          { role: "user", content: "hello" },
          { role: "assistant", content: "Welcome." },
          { role: "user", content: "x".repeat(MAX_CHAT_MESSAGE_CHARS + 1) },
          { role: "assistant", content: "" },
        ],
        CHAT_MESSAGE_TOO_LONG_ERROR,
      ],
    ])("refuses a newest user message that is %s, before any session read", async (_label, messages, error) => {
      const response = await post(messages);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error });
      expect(mocks.sessionGet).not.toHaveBeenCalled();
      expect(mocks.streamAiText).not.toHaveBeenCalled();
    });

    it("accepts a newest user message of exactly the limit, unchanged", async () => {
      const content = "x".repeat(MAX_CHAT_MESSAGE_CHARS);
      const response = await post([{ role: "user", content }]);

      expect(response.status).toBe(200);
      expect(mocks.compactHistory.mock.calls[0][0]).toEqual([{ role: "user", content }]);
    });

    it("truncates older entries over their cap instead of refusing the turn", async () => {
      const response = await post([
        { role: "user", content: "u".repeat(MAX_CHAT_MESSAGE_CHARS + 10) },
        { role: "assistant", content: "a".repeat(20_000) },
        { role: "user", content: "next" },
      ]);

      expect(response.status).toBe(200);
      const history = mocks.compactHistory.mock.calls[0][0];
      expect(history[0].content).toBe(`${"u".repeat(MAX_CHAT_MESSAGE_CHARS)}\n[truncated]`);
      expect(history[1].content).toBe(`${"a".repeat(16_000)}\n[truncated]`);
      expect(history[2]).toEqual({ role: "user", content: "next" });
    });

    const turns = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `turn ${i}`,
      }));

    it("keeps only the newest messages, from a user message, past twice the turn cap", async () => {
      // The Easy cap is 40 turns: 80 messages are kept. Of 83, the window
      // would open on reply 3, so it opens on user message 4.
      const response = await post(turns(83));

      expect(response.status).toBe(200);
      const history = mocks.compactHistory.mock.calls[0][0];
      expect(history).toHaveLength(79);
      expect(history[0]).toEqual({ role: "user", content: "turn 4" });
      expect(history.at(-1)).toEqual({ role: "user", content: "turn 82" });
    });

    it("still ends a long session with the closing message at its cap", async () => {
      mocks.reserveAiTurn.mockResolvedValue("capped");
      const response = await post(turns(81));

      expect(response.status).toBe(200);
      expect(await response.text()).toContain('"sessionLimitReached":true');
    });

    it("answers a long mock-mode session, which spends no turns", async () => {
      mocks.getAiReadiness.mockReturnValue({ ready: true, mockMode: true });
      const response = await post(turns(201));

      expect(response.status).toBe(200);
      expect(await response.text()).toContain("data: [DONE]");
    });

    it("does not split a surrogate pair when it truncates", async () => {
      const response = await post([
        { role: "user", content: `${"u".repeat(MAX_CHAT_MESSAGE_CHARS - 1)}\u{1F600}` },
        { role: "user", content: "next" },
      ]);

      expect(response.status).toBe(200);
      expect(mocks.compactHistory.mock.calls[0][0][0].content).toBe(
        `${"u".repeat(MAX_CHAT_MESSAGE_CHARS - 1)}\n[truncated]`,
      );
    });
  });

  it("reuses the rate-limit session lookup on hot chat requests", async () => {
    const sessionToken = "11111111-1111-4111-8111-111111111111";
    mocks.getAiReadiness.mockReturnValue({ ready: true, mockMode: true });
    mocks.generateMockChatResponse.mockReturnValue("mock chat response");

    const app = express();
    app.use(express.json());
    app.use("/api/chat", aiRateLimit, chatRouter);

    const server = await new Promise<Server>((resolve) => {
      const listeningServer = app.listen(0, "127.0.0.1", () => resolve(listeningServer));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...defaultChatBody(),
          sessionToken,
        }),
      });

      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toContain("mock chat response");
      expect(mocks.sessionGet).toHaveBeenCalledTimes(1);
      expect(mocks.sessionGet).toHaveBeenCalledWith(sessionToken);
      // Mock mode answers above the charge point, so no provider is reached
      // and no slot of the shared budget is spent.
      expect(mocks.chargeAiBudget).not.toHaveBeenCalled();
    } finally {
      await close(server);
    }
  });

  it("charges nothing when the AI runtime is unready and the route answers 503", async () => {
    mocks.getAiReadiness.mockReturnValue({
      ready: false,
      mockMode: false,
      reasons: ["AI_AZURE_OPENAI_API_KEY is not set"],
    });

    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });

      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({
        error: "AI runtime configuration is invalid",
        details: ["AI_AZURE_OPENAI_API_KEY is not set"],
      });
    });

    // The readiness refusal is the one exemption an app-level store assertion
    // cannot reach -- a well-formed body gets past payload validation, so only
    // the route's own ordering keeps this request off the shared budget.
    expect(mocks.chargeAiBudget).not.toHaveBeenCalled();
    expect(mocks.streamAiText).not.toHaveBeenCalled();
  });

  it("captures stream failures after SSE headers are sent", async () => {
    const streamError = new Error("stream exploded");

    const failingStream: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            throw streamError;
          },
        };
      },
    };

    mocks.streamAiText.mockReturnValue(failingStream);

    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });

      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toContain('data: {"error":"Chat stream failed"}');
      expect(mocks.captureBackendRouteError).toHaveBeenCalledTimes(1);
      expect(mocks.captureBackendRouteError.mock.calls[0]?.[1]).toBe(streamError);
      expect(mocks.captureBackendRouteError.mock.calls[0]?.[2]).toBe("Chat stream failed");
    });
  });

  it.each([
    ["error", new TypeError("said by the provider"), { reason: "error", errorName: "TypeError" }],
    ["throttled", new AiThrottledError("slow down"), { reason: "throttled", errorName: "AiThrottledError" }],
    ["budget_exhausted", new AiQuotaExhaustedError("daily", "spent"), { reason: "budget_exhausted", errorName: "AiQuotaExhaustedError" }],
    ["empty_reply", null, { reason: "empty_reply" }],
  ])("logs one [chat-failure] line without the error's message: %s", async (_reason, error, fields) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // eslint-disable-next-line require-yield
    mocks.streamAiText.mockImplementation(async function* () {
      if (error) throw error;
    });

    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });
      await response.text();
    });

    const lines = log.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[chat-failure]"));
    log.mockRestore();
    expect(lines).toEqual([`[chat-failure] ${JSON.stringify(fields)}`]);
  });

  it.each([
    ["minute-exhausted", "answered", "budget_refused"],
    ["viewer-exhausted", "viewer", "budget_refused"],
    ["daily-exhausted", "daily", "budget_exhausted"],
    ["daily-exhausted", "answered", "budget_exhausted"],
    ["store-unavailable", "unavailable", "budget_unavailable"],
  ] as const)("logs a budget refusal by its cause: %s, %s", async (header, outcome, reason) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.chargeAiBudget.mockImplementation(async (res: express.Response) => {
      res.setHeader("x-sresim-ai-budget", header);
      if (outcome === "answered") res.status(429).json({});
      return outcome;
    });
    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });
      await response.text();
    });
    const lines = log.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[chat-failure]"));
    log.mockRestore();
    expect(lines).toEqual([`[chat-failure] ${JSON.stringify({ reason })}`]);
  });

  it("logs a reply the provider cut off after some text", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.streamAiText.mockImplementation(async function* () {
      yield "Half an ans";
      yield new AiStreamCutOffEvent();
    });
    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });
      expect(await response.text()).toContain("[DONE]");
    });
    const lines = log.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("[chat-failure]"));
    log.mockRestore();
    expect(lines).toEqual(['[chat-failure] {"reason":"cut_off"}']);
  });

  it("logs no [chat-failure] line for a complete reply", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.streamAiText.mockImplementation(async function* () {
      yield "Hello";
    });
    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });
      await response.text();
    });
    const lines = log.mock.calls.filter(([line]) => String(line).startsWith("[chat-failure]"));
    log.mockRestore();
    expect(lines).toEqual([]);
  });

  it("streams responses chunk-by-chunk unchanged, leaving oc blocks intact", async () => {
    // Every platform streams verbatim now — there is no AKS-only buffering or
    // CLI rewrite. AKS kubectl-only correctness is enforced by the prompt,
    // scoped KB, the frontend, and the `/command` route, not by mutating chunks.
    mocks.streamAiText.mockImplementation(async function* () {
      yield "```oc\n";
      yield "oc get nodes\n```";
    });

    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });

      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain(`data: ${JSON.stringify({ text: "```oc\n" })}\n\n`);
      expect(body).toContain(`data: ${JSON.stringify({ text: "oc get nodes\n```" })}\n\n`);
      expect(body).not.toContain("kubectl");
    });
  });

  it("streams AKS chunks incrementally without whole-response buffering", async () => {
    // Regression guard for the removed AKS-only buffering: an AKS session must
    // flush the first SSE text event BEFORE the AI stream finishes. If a future
    // change reintroduced AKS buffering, the first event would only arrive after
    // the whole response completed and this assertion would fail.
    const aksScenario = {
      id: "scenario_aks_easy",
      platform: "aks",
      title: "AKS Test Scenario",
      difficulty: "easy",
      description: "AKS scenario description",
      incidentTicket: {
        id: "IcM-AKS",
        severity: "Sev3",
        title: "AKS ticket title",
        description: "AKS ticket description",
        customerImpact: "Low",
        reportedTime: "2026-05-01T10:00:00.000Z",
        clusterName: "aks-cluster-test",
        region: "eastus",
      },
      clusterContext: {
        name: "aks-cluster-test",
        version: "1.31.2",
        region: "eastus",
        nodeCount: 3,
        status: "Degraded",
        recentEvents: [],
        alerts: [],
        upgradeHistory: [],
      },
    };
    mocks.sessionGet.mockResolvedValueOnce({
      token: "session-123",
      platform: "aks",
      difficulty: "easy",
      scenarioId: "scenario_aks_easy",
      scenarioTitle: "AKS Test Scenario",
      scenarioPayload: JSON.stringify(aksScenario),
      startTime: Date.now(),
      used: false,
      trafficSource: "player",
      identityKind: "anonymous",
      githubUserId: null,
      githubLogin: null,
      anonymousClaimKey: null,
      persistentScoreEligible: false,
    });

    const allowSecondChunk = createDeferred<void>();
    let streamCompleted = false;
    mocks.streamAiText.mockImplementation(async function* () {
      yield "First";
      await allowSecondChunk.promise;
      yield " second";
      streamCompleted = true;
    });

    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");

      const sse = createSseReader(response);
      const firstEvent = await readNextSseEvent(sse, "first AKS SSE chunk");

      // The first chunk is delivered before the generator yields the second.
      expect(firstEvent).toBe(`data: ${JSON.stringify({ text: "First" })}\n\n`);
      expect(streamCompleted).toBe(false);

      allowSecondChunk.resolve();

      const secondEvent = await readNextSseEvent(sse, "second AKS SSE chunk");
      // No marker in the reply, so the route restates the current phase.
      const phaseEvent = await readNextSseEvent(sse, "phase fallback before DONE AKS SSE chunk");
      const doneEvent = await readNextSseEvent(sse, "DONE AKS SSE chunk");
      expect(phaseEvent).toBe(`data: ${JSON.stringify({ text: "\n[PHASE:reading]" })}\n\n`);

      expect(secondEvent).toBe(`data: ${JSON.stringify({ text: " second" })}\n\n`);
      expect(doneEvent).toBe("data: [DONE]\n\n");
    });
  });

  it.each([
    ["before the first word", [], 1],
    ["halfway through", ["Half an "], 0],
  ])("cancels the model call when the player leaves %s, and reports no error", async (_when, chunks, refunds) => {
    let signal: AbortSignal | undefined;
    mocks.streamAiText.mockImplementation(async function* (request: { signal: AbortSignal }) {
      signal = request.signal;
      yield* chunks;
      await new Promise((_, reject) => {
        request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
      });
    });

    await withChatServer(async (url) => {
      const leave = new AbortController();
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
        signal: leave.signal,
      });
      expect(response.status).toBe(200);
      await vi.waitFor(() => expect(signal).toBeDefined());
      expect(signal?.aborted).toBe(false);

      leave.abort();

      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    });
    expect(mocks.captureBackendRouteError).not.toHaveBeenCalled();
    expect(mocks.releaseAiTurn).toHaveBeenCalledTimes(refunds);
  });

  it("starts the model call already cancelled when the player left before it", async () => {
    const leave = new AbortController();
    mocks.reserveAiTurn.mockImplementation(async () => {
      leave.abort();
      await new Promise((resolve) => setTimeout(resolve, 100));
      return "reserved";
    });
    let abortedAtStart: boolean | undefined;
    mocks.streamAiText.mockImplementation(async function* (request: { signal: AbortSignal }) {
      abortedAtStart = request.signal.aborted;
      yield* [];
      request.signal.throwIfAborted();
    });

    await withChatServer(async (url) => {
      await expect(
        fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(defaultChatBody()),
          signal: leave.signal,
        }),
      ).rejects.toThrow();
      await vi.waitFor(() => expect(abortedAtStart).toBe(true));
    });
    expect(mocks.captureBackendRouteError).not.toHaveBeenCalled();
  });

  it("does not cancel a call that finished normally", async () => {
    let signal: AbortSignal | undefined;
    mocks.streamAiText.mockImplementation(async function* (request: { signal: AbortSignal }) {
      signal = request.signal;
      yield "Hello";
    });
    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });
      await response.text();
    });
    expect(signal?.aborted).toBe(false);
  });

  describe("the player's terminal", () => {
    async function postChat(extra: Record<string, unknown>, scenario: unknown = null) {
      mocks.streamAiText.mockImplementation(async function* () {
        yield "ok";
      });
      let status = 0;
      await withChatServer(async (url) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...defaultChatBody(), scenario, ...extra }),
        });
        status = response.status;
        await response.text();
      });
      return { status, terminal: mocks.buildSystemPrompt.mock.calls[0]?.[5] };
    }

    async function machineLossSession(): Promise<Scenario> {
      const scenario = JSON.parse(
        readFileSync(
          join(__dirname, "../../../scenarios/openshift/easy/master-node-deleted.json"),
          "utf8",
        ).replace(/\{\{(?:minutesAgo|daysAgo):\d+\}\}/g, "2026-12-12T12:00:00.000Z"),
      ) as Scenario;
      mocks.sessionGet.mockResolvedValue({
        ...(await mocks.sessionGet()),
        scenarioId: scenario.id,
        scenarioTitle: scenario.title,
        scenarioPayload: JSON.stringify(scenario),
      });
      return scenario;
    }

    it("hands the prompt the bounded history, dropping malformed entries", async () => {
      const entries = Array.from({ length: 30 }, (_, index) => ({
        command: `oc get pods -n ns-${index}`,
        output: "x".repeat(2_000),
        type: "oc",
        exitCode: 0,
      }));
      const { status, terminal } = await postChat({
        commandHistory: [
          ...entries.slice(0, 26),
          { command: "rm -rf /", output: "", type: "bash" },
          { command: 42, output: "nope", type: "oc" },
          "not an entry",
          {
            command: "oc get machines -n openshift-machine-api -w",
            output: "NAME PHASE",
            type: "oc",
            exitCode: 0,
            mode: "scenario-state",
            watchRows: ["m-1 Running", 7, "m-2 Deleting"],
          },
        ],
      });

      expect(status).toBe(200);
      // The last 24 entries, of which the three malformed ones are dropped.
      expect(terminal.history).toHaveLength(21);
      expect(terminal.history[0].command).toBe("oc get pods -n ns-6");
      expect(terminal.history[0].output).toBe(`${"x".repeat(392)}\n...(truncated)\n${"x".repeat(392)}`);
      expect(terminal.history.at(-1)).toEqual({
        command: "oc get machines -n openshift-machine-api -w",
        output: "NAME PHASE",
        exitCode: 0,
        mode: "scenario-state",
        watchRows: ["m-1 Running", "m-2 Deleting"],
      });
      // Not a modelled machine-loss scenario: no replayed state.
      expect(terminal.clusterState).toBeNull();
    });

    it("answers without the terminal when the client sends none or garbage", async () => {
      for (const extra of [{}, { commandHistory: "oops", mutations: { a: 1 }, clientTime: "now" }]) {
        mocks.buildSystemPrompt.mockClear();
        const { status, terminal } = await postChat(extra);
        expect(status).toBe(200);
        expect(terminal).toEqual({ history: [], clusterState: null });
      }
    });

    it.each([
      [true, true],
      [false, false],
      ["yes", false],
      [undefined, false],
    ])("tells the coach whether the Dashboard was opened (%s)", async (dashboardOpened, expected) => {
      await postChat({ dashboardOpened });
      expect(mocks.buildSystemPrompt.mock.calls[0]?.[6]).toBe(expected);
    });

    it("gives the coach the replayed cluster state after the player's deletion", async () => {
      const scenario = await machineLossSession();
      const failed = "ocp-prod-eastus2-04-x7k2p-master-2";
      const deleteCommand = `oc delete machine ${failed} -n openshift-machine-api`;
      // A client clock an hour behind: unaligned, the deletion would replay
      // as an hour old and the Machine would be gone.
      const clientNow = Date.now() - 3_600_000;
      const { status, terminal } = await postChat(
        {
          commandHistory: [
            {
              command: deleteCommand,
              output: `machine.machine.openshift.io "${failed}" deleted`,
              type: "oc",
              exitCode: 0,
              mode: "scenario-state",
            },
          ],
          stateMutated: true,
          mutations: [{ command: deleteCommand, at: clientNow - 1_000, rendered: true }],
          clientTime: clientNow,
        },
        scenario,
      );

      expect(status).toBe(200);
      expect(terminal.history[0].command).toBe(deleteCommand);
      expect(terminal.clusterState).toMatch(new RegExp(`${failed}\\s+Deleting`));
      expect(terminal.clusterState).toContain(`machine ${failed} deleted at`);
    });

    it("answers with no state when reported times overflow the server clock", async () => {
      const scenario = await machineLossSession();
      const { status, terminal } = await postChat(
        {
          commandHistory: [{ command: "oc get nodes", output: "x", type: "oc", exitCode: 0 }],
          stateMutated: true,
          mutations: [
            {
              command: "oc delete machine ocp-prod-eastus2-04-x7k2p-master-2 -n openshift-machine-api",
              at: -1e308,
              rendered: true,
            },
          ],
          clientTime: 1e308,
        },
        scenario,
      );
      expect(status).toBe(200);
      expect(terminal.clusterState).toBeNull();
      // Rejected as a bad list, not caught as a renderer failure.
      expect(mocks.captureBackendRouteError).not.toHaveBeenCalled();
    });

    // The state is replayed only once the player has run a command.
    const readOnly = {
      commandHistory: [{ command: "oc get co", output: "x", type: "oc", exitCode: 0 }],
      mutations: [],
    };

    it("withholds the cluster state until the player has run a command", async () => {
      const scenario = await machineLossSession();
      const { terminal } = await postChat({ mutations: [], clientTime: Date.now() }, scenario);
      expect(terminal).toEqual({ history: [], clusterState: null });
    });

    it("withholds the state while every command was refused", async () => {
      const scenario = await machineLossSession();
      const refused = { type: "oc", command: "oc get nodes", output: "refused", exitCode: 1, mode: "refused" };
      const { terminal } = await postChat({ commandHistory: [refused], clientTime: Date.now() }, scenario);
      expect(terminal.history).toHaveLength(1);
      expect(terminal.clusterState).toBeNull();
    });

    it("answers without the state when the renderer fails", async () => {
      const scenario = await machineLossSession();
      vi.mocked(describeOpenShiftState).mockImplementationOnce(() => {
        throw new RangeError("Invalid time value");
      });
      const { status, terminal } = await postChat({ ...readOnly, clientTime: Date.now() }, scenario);
      expect(status).toBe(200);
      expect(terminal.clusterState).toBeNull();
      expect(mocks.captureBackendRouteError).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(RangeError),
        "Chat cluster state replay failed",
      );
    });

    it("shows the scenario's own state before any change", async () => {
      const scenario = await machineLossSession();
      const { terminal } = await postChat({ ...readOnly, clientTime: Date.now() }, scenario);
      expect(terminal.clusterState).toMatch(/ocp-prod-eastus2-04-x7k2p-master-2\s+Failed/);
      expect(terminal.clusterState).not.toContain("deleted at");
    });
  });

  it.each([
    ["before the first command", [], false],
    ["after a command that was refused", [{ type: "oc", command: "oc get nodes", output: "refused", exitCode: 1, mode: "refused" }], false],
    ["after a command that ran", [{ type: "oc", command: "oc get nodes", output: "node-1 Ready", exitCode: 0 }], true],
  ])("uses the stored description only once a command ran: %s", async (_when, commandHistory, told) => {
    const actual = await vi.importActual<typeof import("../lib/prompts/system")>(
      "../lib/prompts/system",
    );
    mocks.buildSystemPrompt.mockImplementation(actual.buildSystemPrompt);
    mocks.streamAiText.mockImplementation(async function* () {
      yield "Hello";
    });
    const scenario = toPlayerScenario(JSON.parse((await mocks.sessionGet()).scenarioPayload));

    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...defaultChatBody(), scenario, commandHistory }),
      });
      expect(response.status).toBe(200);
      await response.text();
      const system = mocks.streamAiText.mock.calls[0]?.[0].system;
      expect(system.includes("Test scenario description")).toBe(told);
      expect(system.includes("the player has run no command. You do not know the cause")).toBe(!told);
      const queryTerms = mocks.queryKnowledgeSections.mock.calls[0]?.[1];
      expect(queryTerms.includes("Test scenario description")).toBe(told);
      expect(queryTerms.includes(scenario.incidentTicket.description)).toBe(!told);
    });
  });

  it("rejects invalid stored session scenario payloads", async () => {
    mocks.sessionGet.mockResolvedValueOnce({
      token: "session-123",
      platform: "openshift",
      difficulty: "easy",
      scenarioId: "scenario_test_easy",
      scenarioTitle: "Test Scenario",
      scenarioPayload: "{",
      startTime: Date.now(),
      used: false,
      trafficSource: "player",
      identityKind: "anonymous",
      githubUserId: null,
      githubLogin: null,
      anonymousClaimKey: null,
      persistentScoreEligible: false,
    });

    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: "Session scenario context is unavailable",
      });
    });
  });

  it.each([
    ["daily", DAY_SPENT_MESSAGE],
    [
      "credits",
      "The shared AI budget is spent, so this investigation ends here with your score so far. Please come back later.",
    ],
  ] as const)("ends the game when the provider refuses for a spent budget (%s)", async (scope, message) => {
    // eslint-disable-next-line require-yield
    mocks.streamAiText.mockImplementation(async function* () {
      throw new AiQuotaExhaustedError(scope, "The shared account is spent.");
    });

    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });

      expect(response.status).toBe(200);
      expect(await response.text()).toBe(endFrames(message));
    });
    expect(mocks.generateMockChatResponse).not.toHaveBeenCalled();
  });

  it("keeps a partial answer and ends the game below it", async () => {
    mocks.streamAiText.mockImplementation(async function* () {
      yield "the first half of a real answer";
      throw new AiQuotaExhaustedError("daily", "The shared budget is spent.");
    });

    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });

      const body = await response.text();
      expect(body).toContain('data: {"text":"the first half of a real answer"}');
      expect(body.endsWith(endFrames(`\n\n${DAY_SPENT_MESSAGE}`))).toBe(true);
    });
  });

  it("reports the stream failure normally when degradation is switched off", async () => {
    mocks.shouldDegradeOnQuotaExhausted.mockReturnValue(false);
    // eslint-disable-next-line require-yield
    mocks.streamAiText.mockImplementation(async function* () {
      throw new AiQuotaExhaustedError("credits", "The shared account is out of credit.");
    });

    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });

      await expect(response.text()).resolves.toContain('data: {"error":"Chat stream failed"}');
    });
  });
  it("ends the game when the shared budget is spent, without opening a stream", async () => {
    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("x-sresim-session-limit")).toBe("reached");
      expect(await response.text()).toBe(endFrames(DAY_SPENT_MESSAGE));
    }, { budgetExhausted: true });

    expect(mocks.streamAiText).not.toHaveBeenCalled();
    expect(mocks.generateMockChatResponse).not.toHaveBeenCalled();
  });

  it("answers a spent shared budget with 429 when degradation is switched off", async () => {
    mocks.shouldDegradeOnQuotaExhausted.mockReturnValue(false);

    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });

      // A 429 is still available here only because nothing has been written
      // yet; once the stream starts the quota path has to answer in frames.
      // Nothing was simulated on this path, so the header stays on the cause.
      await expectDailyBudgetRefusal(response);
    }, { budgetExhausted: true });

    expect(mocks.streamAiText).not.toHaveBeenCalled();
  });

  it.each([true, false])("answers an unreadable budget store with 503 and keeps the game (degrade=%s)", async (degrade) => {
    mocks.shouldDegradeOnQuotaExhausted.mockReturnValue(degrade);

    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });

      // Not the refusal of the case above: nothing was observed and nothing spent, so the client is asked back in
      // a minute rather than at midnight UTC.
      await expectBudgetUnavailableRefusal(response);
    }, { budgetStoreUnavailable: true });

    expect(mocks.streamAiText).not.toHaveBeenCalled();
  });
});

describe("chatRouter session AI turn cap", () => {
  const sessionScenario = {
    id: "scenario_test_easy",
    platform: "openshift",
    title: "Test Scenario",
    difficulty: "easy",
    description: "Test scenario description",
    incidentTicket: {
      id: "IcM-TEST",
      severity: "Sev3",
      title: "Ticket title",
      description: "Ticket description",
      customerImpact: "Low",
      reportedTime: "2026-05-01T10:00:00.000Z",
      clusterName: "cluster-test",
      region: "eastus",
    },
    clusterContext: {
      name: "cluster-test",
      version: "4.19.0",
      region: "eastus",
      nodeCount: 3,
      status: "Degraded",
      recentEvents: [],
      alerts: [],
      upgradeHistory: [],
    },
  };

  function liveSession(overrides: Record<string, unknown> = {}) {
    return {
      token: "session-123",
      platform: "openshift",
      difficulty: "easy",
      scenarioId: "scenario_test_easy",
      scenarioTitle: "Test Scenario",
      scenarioPayload: JSON.stringify(sessionScenario),
      startTime: Date.now(),
      used: false,
      trafficSource: "player",
      identityKind: "anonymous",
      githubUserId: null,
      githubLogin: null,
      anonymousClaimKey: null,
      persistentScoreEligible: false,
      aiTurns: 0,
      lastActivityAt: Date.now(),
      ...overrides,
    };
  }

  async function postChat(
    options: { budgetExhausted?: boolean } = {},
  ): Promise<{ status: number; headers: Headers; body: string }> {
    let result: { status: number; headers: Headers; body: string } | undefined;
    await withChatServer(async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(defaultChatBody()),
      });
      result = { status: response.status, headers: response.headers, body: await response.text() };
    }, options);
    if (!result) throw new Error("no response");
    return result;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.SESSION_AI_TURN_CAP_EASY;
    mocks.getAiReadiness.mockReturnValue({ ready: true, mockMode: false });
    mocks.shouldDegradeOnQuotaExhausted.mockReturnValue(true);
    mocks.chargeAiBudget.mockResolvedValue("ok");
    mocks.reserveAiTurn.mockResolvedValue("reserved");
    mocks.releaseAiTurn.mockResolvedValue(undefined);
    mocks.touch.mockResolvedValue(undefined);
    mocks.loadKnowledgeSections.mockResolvedValue([]);
    mocks.queryKnowledgeSections.mockReturnValue("");
    mocks.buildSystemPrompt.mockReturnValue("system prompt");
    mocks.estimateTokens.mockReturnValue(0);
    mocks.compactHistory.mockReturnValue({
      messages: [],
      compacted: false,
      compactedCount: 0,
      originalCount: 1,
      estimatedTokensBefore: 0,
      estimatedTokensAfter: 0,
    });
    mocks.getSessionStore.mockReturnValue({
      get: mocks.sessionGet,
      reserveAiTurn: mocks.reserveAiTurn,
      releaseAiTurn: mocks.releaseAiTurn,
      touch: mocks.touch,
    });
    mocks.sessionGet.mockResolvedValue(liveSession());
    mocks.streamAiText.mockImplementation(async function* () {
      yield "model reply";
    });
  });

  afterEach(() => {
    delete process.env.SESSION_AI_TURN_CAP_EASY;
    vi.restoreAllMocks();
  });

  function streamThatFails(error: Error, chunksBefore: string[] = []): AsyncIterable<string> {
    return {
      [Symbol.asyncIterator]() {
        const pending = [...chunksBefore];
        return {
          next: async () => {
            const chunk = pending.shift();
            if (chunk !== undefined) return { value: chunk, done: false };
            throw error;
          },
        };
      },
    };
  }

  // The turn is settled in the route's `finally`, after the response is on
  // the wire, so a release is awaited rather than asserted synchronously.
  async function expectTurnReleased(): Promise<void> {
    await vi.waitFor(() => expect(mocks.releaseAiTurn).toHaveBeenCalledWith("session-123"));
    expect(mocks.releaseAiTurn).toHaveBeenCalledTimes(1);
  }

  async function expectTurnKept(): Promise<void> {
    // Give a stray release the same chance to land before asserting none did.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.releaseAiTurn).not.toHaveBeenCalled();
  }

  it("ends the game with a non-AI closing message once the cap is reached", async () => {
    mocks.reserveAiTurn.mockResolvedValue("capped");

    const { status, headers, body } = await postChat();

    expect(status).toBe(200);
    expect(headers.get("x-sresim-session-limit")).toBe("reached");
    expect(body).toContain("Session limit reached");
    expect(body).toContain("all 40 AI turns");
    expect(body).toContain('data: {"sessionLimitReached":true,"aiTurnCap":40}');
    expect(body).toContain("data: [DONE]");
    // The store is asked with the Easy default cap and refuses atomically.
    expect(mocks.reserveAiTurn).toHaveBeenCalledWith("session-123", 40);
    expect(mocks.chargeAiBudget).not.toHaveBeenCalled();
    expect(mocks.streamAiText).not.toHaveBeenCalled();
    await expectTurnKept();
  });

  it("reads the cap for the session's difficulty from the environment", async () => {
    process.env.SESSION_AI_TURN_CAP_EASY = "2";
    mocks.reserveAiTurn.mockResolvedValue("capped");

    const { body } = await postChat();

    expect(mocks.reserveAiTurn).toHaveBeenCalledWith("session-123", 2);
    expect(body).toContain('"aiTurnCap":2');
  });

  it("refuses a session consumed or expired since it was read, without a provider call", async () => {
    mocks.reserveAiTurn.mockResolvedValue("not-live");

    const { status, body } = await postChat();

    expect(status).toBe(403);
    expect(JSON.parse(body)).toEqual({ error: SESSION_EXPIRED_MESSAGE });
    expect(mocks.chargeAiBudget).not.toHaveBeenCalled();
    expect(mocks.streamAiText).not.toHaveBeenCalled();
  });

  it("keeps the turn once the model streamed text", async () => {
    const { body } = await postChat();

    expect(body).toContain('data: {"text":"model reply"}');
    expect(body).not.toContain("sessionLimitReached");
    expect(mocks.chargeAiBudget).toHaveBeenCalledTimes(1);
    await expectTurnKept();
  });

  it("hands the turn back when the shared budget is spent", async () => {
    await postChat({ budgetExhausted: true });

    await expectTurnReleased();
  });

  it("hands the turn back when the provider throttles before any text", async () => {
    mocks.streamAiText.mockReturnValue(streamThatFails(new AiThrottledError("slow down")));

    await postChat();

    await expectTurnReleased();
  });

  it("hands the turn back when the stream fails or times out before any text", async () => {
    const timeout = Object.assign(new Error("aborted"), { name: "AbortError" });
    mocks.streamAiText.mockReturnValue(streamThatFails(timeout));

    const { body } = await postChat();

    expect(body).toContain('"error"');
    await expectTurnReleased();
  });

  it("hands the turn back when a provider quota error ends the game", async () => {
    mocks.streamAiText.mockReturnValue(
      streamThatFails(new AiQuotaExhaustedError("daily", "spent")),
    );

    const { body } = await postChat();

    expect(body).toContain('"sessionLimitReached":true');
    await expectTurnReleased();
  });

  it("keeps the turn when the model had already streamed text before the quota error", async () => {
    mocks.streamAiText.mockReturnValue(
      streamThatFails(new AiQuotaExhaustedError("daily", "spent"), ["partial answer"]),
    );

    const { body } = await postChat();

    expect(body).toContain("partial answer");
    await expectTurnKept();
  });

  it("hands the turn back when the route fails before calling the provider", async () => {
    mocks.loadKnowledgeSections.mockRejectedValue(new Error("knowledge base unreadable"));

    const { status } = await postChat();

    expect(status).toBe(500);
    await expectTurnReleased();
  });

  it("charges the per-viewer share, and the provider's retries, to the session's GitHub owner", async () => {
    mocks.sessionGet.mockResolvedValue(
      liveSession({ identityKind: "github", githubUserId: "4242", githubLogin: "octocat" }),
    );

    await postChat();

    expect(mocks.chargeAiBudget).toHaveBeenCalledWith(expect.anything(), {
      viewerKey: "viewer:4242",
    });
    expect(mocks.streamAiText).toHaveBeenCalledWith(
      expect.objectContaining({ budgetViewerKey: "viewer:4242" }),
    );
  });

  it("charges an anonymous session's share to its claim key, whatever cookie or address it arrives with", async () => {
    mocks.sessionGet.mockResolvedValue(liveSession({ anonymousClaimKey: "claim-abc" }));

    await postChat();

    expect(mocks.chargeAiBudget).toHaveBeenCalledWith(expect.anything(), {
      viewerKey: "anonymous-claim:claim-abc",
    });
  });

  it("refreshes the idle clock in mock mode without spending a turn", async () => {
    mocks.getAiReadiness.mockReturnValue({ ready: true, mockMode: true });
    mocks.generateMockChatResponse.mockReturnValue("mock reply");

    await postChat();

    expect(mocks.touch).toHaveBeenCalledWith("session-123");
    expect(mocks.reserveAiTurn).not.toHaveBeenCalled();
  });
});
