import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateAiText, generateAiToolCall, getTurnFeedbackMode, streamAiText } from "../ai-runtime";
import { _resetForTests } from "../token-logger";
import { createToolCallAccumulator } from "./openai-compatible";
import { AiToolCallEvent, type AiToolDefinition } from "./types";

const TEST_ENV_KEYS = [
  "AI_PROVIDER",
  "AI_OPENROUTER_API_KEY",
  "AI_OPENROUTER_MODEL",
  "AI_OPENROUTER_BASE_URL",
  "AI_GLOBAL_BUDGET_ENABLED",
  "AI_TURN_FEEDBACK",
] as const;
const ORIGINAL_ENV = Object.fromEntries(TEST_ENV_KEYS.map((key) => [key, process.env[key]]));

function streamResponse(events: unknown[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

const text = (content: string) => ({ choices: [{ delta: { content } }] });
const toolDelta = (delta: Record<string, unknown>, finish: string | null = null) => ({
  choices: [{ delta: { tool_calls: [delta] }, finish_reason: finish }],
});

const TOOL: AiToolDefinition = {
  name: "turn_feedback",
  description: "Phase and scores.",
  parameters: { type: "object", properties: {} },
  ack: "Recorded.",
};

const REQUEST = {
  system: "You are the DM.",
  messages: [{ role: "user" as const, content: "I checked the dashboard." }],
  maxTokens: 64,
  route: "chat" as const,
};

async function collect<T>(stream: AsyncGenerator<T, void, void>): Promise<T[]> {
  const out: T[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

function sentBody(fetchMock: ReturnType<typeof vi.fn>, call = 0): Record<string, unknown> {
  const [, init] = fetchMock.mock.calls[call] as [string, RequestInit];
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

describe("streamed tool calls (OpenAI-compatible transport)", () => {
  beforeEach(() => {
    for (const key of TEST_ENV_KEYS) delete process.env[key];
    _resetForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_OPENROUTER_API_KEY = "test-key";
    process.env.AI_OPENROUTER_MODEL = "vendor/model:free";
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    for (const key of TEST_ENV_KEYS) {
      if (ORIGINAL_ENV[key] === undefined) delete process.env[key];
      else process.env[key] = ORIGINAL_ENV[key];
    }
  });

  it("reassembles a call whose name and arguments are split across deltas, after the text", async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse([
      text("Nice catch. "),
      text("Check the machines next."),
      toolDelta({ index: 0, id: "call_a", type: "function", function: { name: "turn_feedback", arguments: "" } }),
      toolDelta({ index: 0, function: { arguments: '{"phase":"fa' } }),
      toolDelta({ index: 0, function: { arguments: 'cts","scores":[{"dimension":"safety",' } }),
      toolDelta({ index: 0, function: { arguments: '"points":3,"reason":"Dashboard first"}]}' } }, "tool_calls"),
    ]));
    vi.stubGlobal("fetch", fetchMock);

    const chunks = await collect(streamAiText({ ...REQUEST, tools: [TOOL] }));

    expect(chunks).toEqual([
      "Nice catch. ",
      "Check the machines next.",
      new AiToolCallEvent(
        "turn_feedback",
        '{"phase":"facts","scores":[{"dimension":"safety","points":3,"reason":"Dashboard first"}]}',
      ),
    ]);
    // Text and call in one response: one request, no follow-up.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("offers the tools and replays a recorded call in history as a call plus its acknowledgement", async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse([text("ok")]));
    vi.stubGlobal("fetch", fetchMock);

    await collect(streamAiText({
      ...REQUEST,
      tools: [TOOL],
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "Welcome.",
          toolCall: { name: "turn_feedback", arguments: '{"phase":"reading","scores":[]}' },
        },
        { role: "user", content: "next" },
      ],
    }));

    const body = sentBody(fetchMock);
    expect(body.tools).toEqual([{
      type: "function",
      function: { name: "turn_feedback", description: "Phase and scores.", parameters: { type: "object", properties: {} } },
    }]);
    expect(body).not.toHaveProperty("tool_choice");
    expect(body.messages).toEqual([
      { role: "system", content: "You are the DM." },
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "Welcome.",
        tool_calls: [{
          id: "call_1",
          type: "function",
          function: { name: "turn_feedback", arguments: '{"phase":"reading","scores":[]}' },
        }],
      },
      { role: "tool", tool_call_id: "call_1", content: "Recorded." },
      { role: "user", content: "next" },
    ]);
  });

  it("sends neither tools nor replayed calls when the request offers no tools", async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse([text("ok")]));
    vi.stubGlobal("fetch", fetchMock);

    await collect(streamAiText({
      ...REQUEST,
      messages: [
        { role: "assistant", content: "Welcome.", toolCall: { name: "turn_feedback", arguments: "{}" } },
        { role: "user", content: "next" },
      ],
    }));

    const body = sentBody(fetchMock);
    expect(body).not.toHaveProperty("tools");
    expect(body.messages).toEqual([
      { role: "system", content: "You are the DM." },
      { role: "assistant", content: "Welcome." },
      { role: "user", content: "next" },
    ]);
  });

  it("never sends tools on the non-streamed path", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ choices: [{ message: { content: "pong" } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    ));
    vi.stubGlobal("fetch", fetchMock);

    await generateAiText({ ...REQUEST, tools: [TOOL] });

    expect(sentBody(fetchMock)).not.toHaveProperty("tools");
  });

  const jsonResponse = (payload: unknown) => new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

  it("forces a named call on one non-streamed request and returns it", async () => {
    const args = '{"scores":[{"dimension":"safety","points":2,"reason":"ok"}]}';
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      choices: [{ message: { content: null, tool_calls: [{ id: "c", type: "function", function: { name: "turn_feedback", arguments: args } }] } }],
    }));
    vi.stubGlobal("fetch", fetchMock);

    const call = await generateAiToolCall({ ...REQUEST, tools: [TOOL], toolChoice: { name: "turn_feedback" } });

    expect(call).toEqual(new AiToolCallEvent("turn_feedback", args));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = sentBody(fetchMock);
    expect(body).not.toHaveProperty("stream");
    expect(body.tools).toHaveLength(1);
    expect(body.tool_choice).toEqual({ type: "function", function: { name: "turn_feedback" } });
  });

  it.each([
    // A long Retry-After: the request must fail at once, not wait it out.
    ["a 429", () => new Response('{"error":{"message":"rate limited"}}', { status: 429, headers: { "retry-after": "30" } })],
    [
      "a rejected reasoning field",
      () => new Response('{"error":{"message":"Unsupported parameter: reasoning"}}', { status: 400 }),
    ],
  ])("sends a single-attempt request once, even after %s", async (_label, respond) => {
    const fetchMock = vi.fn().mockImplementation(async () => respond());
    vi.stubGlobal("fetch", fetchMock);

    await expect(generateAiToolCall({
      ...REQUEST,
      tools: [TOOL],
      toolChoice: { name: "turn_feedback" },
      singleAttempt: true,
      _reasoningEffortOverride: "low",
    })).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns null, and does not retry, when the forced call is not made", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      choices: [{ message: { content: "I would rather chat." } }],
    }));
    vi.stubGlobal("fetch", fetchMock);

    expect(await generateAiToolCall({ ...REQUEST, tools: [TOOL], toolChoice: { name: "turn_feedback" } }))
      .toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    [undefined, "openrouter", "hybrid"],
    ["tool", "openrouter", "tool"],
    ["markers", "openrouter", "markers"],
    ["hybrid", "azure-openai", "hybrid"],
    [undefined, "vertex", "markers"],
    ["tool", "vertex", "markers"],
  ] as const)("AI_TURN_FEEDBACK=%s on %s resolves to %s", (setting, provider, expected) => {
    if (setting) process.env.AI_TURN_FEEDBACK = setting;
    expect(getTurnFeedbackMode(provider)).toBe(expected);
  });

  it("asks once more, with tools off, when the reply was only a call", async () => {
    const args = '{"phase":"context","scores":[{"dimension":"documentation","points":2,"reason":"Key facts"}]}';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse([
        text("\n"),
        toolDelta({ index: 0, id: "call_x", function: { name: "turn_feedback", arguments: args } }, "tool_calls"),
      ]))
      .mockResolvedValueOnce(streamResponse([text("Good. What does the Dashboard show?")]));
    vi.stubGlobal("fetch", fetchMock);

    const chunks = await collect(streamAiText({ ...REQUEST, tools: [TOOL] }));

    expect(chunks).toEqual([
      "\n",
      new AiToolCallEvent("turn_feedback", args),
      "Good. What does the Dashboard show?",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const followUp = sentBody(fetchMock, 1);
    expect(followUp.tool_choice).toBe("none");
    // OpenRouter validates the schema on every request that carries tool messages.
    expect(followUp.tools).toHaveLength(1);
    expect((followUp.messages as unknown[]).slice(-2)).toEqual([
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "turn_feedback", arguments: args } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "Recorded." },
    ]);
  });

  it("does not follow up a second time when the follow-up is again only a call", async () => {
    const call = toolDelta({ index: 0, function: { name: "turn_feedback", arguments: "{}" } }, "tool_calls");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse([call]))
      .mockResolvedValueOnce(streamResponse([call]));
    vi.stubGlobal("fetch", fetchMock);

    await expect(collect(streamAiText({ ...REQUEST, tools: [TOOL] })))
      .rejects.toThrow("did not include text content");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("drops a call to a tool the request did not offer", async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse([
      text("Hello."),
      toolDelta({ index: 0, function: { name: "delete_cluster", arguments: "{}" } }, "tool_calls"),
    ]));
    vi.stubGlobal("fetch", fetchMock);

    const chunks = await collect(streamAiText({ ...REQUEST, tools: [TOOL] }));

    expect(chunks).toEqual(["Hello."]);
  });
});

describe("createToolCallAccumulator", () => {
  const allowed = new Set(["a", "b"]);

  it("keeps interleaved calls apart by index", () => {
    const acc = createToolCallAccumulator();
    acc.add([{ index: 0, function: { name: "a", arguments: '{"x"' } }]);
    acc.add([{ index: 1, function: { name: "b", arguments: '{"y"' } }]);
    acc.add([{ index: 0, function: { arguments: ":1}" } }, { index: 1, function: { arguments: ":2}" } }]);
    expect(acc.complete(allowed)).toEqual([
      new AiToolCallEvent("a", '{"x":1}'),
      new AiToolCallEvent("b", '{"y":2}'),
    ]);
  });

  it("matches index-less fragments by id, or to the newest call", () => {
    const acc = createToolCallAccumulator();
    acc.add([{ id: "c1", function: { name: "a", arguments: "{" } }]);
    acc.add([{ function: { arguments: '"k":' } }]);
    acc.add([{ id: "c1", function: { arguments: "1}" } }]);
    expect(acc.complete(allowed)).toEqual([new AiToolCallEvent("a", '{"k":1}')]);
  });

  it("does not let a repeated name fragment corrupt the name", () => {
    const acc = createToolCallAccumulator();
    acc.add([{ index: 0, function: { name: "a", arguments: "{" } }]);
    acc.add([{ index: 0, function: { name: "a", arguments: "}" } }]);
    expect(acc.complete(allowed)).toEqual([new AiToolCallEvent("a", "{}")]);
  });

  it("ignores malformed fragments and out-of-range indexes", () => {
    const acc = createToolCallAccumulator();
    acc.add(undefined);
    acc.add([null as never, { index: 999, function: { name: "a", arguments: "{}" } }]);
    acc.add([{ index: -1, function: { name: "a", arguments: "{}" } }]);
    expect(acc.complete(allowed)).toEqual([]);
  });
});
