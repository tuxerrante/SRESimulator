import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateAiText, streamAiText } from "../ai-runtime";
import { hasPaidOpenRouterFallback } from "./openrouter";
import { AiQuotaExhaustedError, AiStreamCutOffEvent, AiThrottledError } from "./types";
import { _resetForTests } from "../token-logger";

const TEST_ENV_KEYS = [
  "AI_PROVIDER",
  "AI_MODEL",
  "AI_REASONING_EFFORT",
  "AI_REASONING_EFFORT_CHAT",
  "AI_REASONING_EFFORT_COMMAND",
  "AI_REASONING_EFFORT_SCENARIO",
  "AI_OPENROUTER_API_KEY",
  "AI_OPENROUTER_BASE_URL",
  "AI_OPENROUTER_MODEL",
  "AI_OPENROUTER_MODEL_CHAT",
  "AI_OPENROUTER_MODEL_COMMAND",
  "AI_OPENROUTER_MODEL_SCENARIO",
  "AI_OPENROUTER_MODEL_PROBE",
  "AI_OPENROUTER_FALLBACK_MODEL",
  "AI_OPENROUTER_SITE_URL",
  "AI_OPENROUTER_APP_TITLE",
  "AI_AZURE_OPENAI_ENDPOINT",
  "AI_AZURE_OPENAI_API_KEY",
  "AI_AZURE_OPENAI_DEPLOYMENT",
  "AI_GLOBAL_BUDGET_ENABLED",
] as const;

const ORIGINAL_ENV_VALUES: Record<string, string | undefined> = {};
for (const key of TEST_ENV_KEYS) {
  ORIGINAL_ENV_VALUES[key] = process.env[key];
}

function restoreTestEnv(): void {
  for (const key of TEST_ENV_KEYS) {
    const originalValue = ORIGINAL_ENV_VALUES[key];
    if (originalValue === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = originalValue;
    }
  }
}

function clearTestEnv(): void {
  for (const key of TEST_ENV_KEYS) {
    delete process.env[key];
  }
}

function okResponse(text: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: text } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function errorResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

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

// Every per-minute retry in these tests honours this header, so the backoff
// costs a millisecond instead of the 1-8s the jittered exponential would.
const IMMEDIATE_RETRY = { "retry-after": "0.001" };

const BASIC_REQUEST = {
  system: "You are helpful.",
  messages: [{ role: "user" as const, content: "hello" }],
  maxTokens: 64,
};

describe("openrouter provider", () => {
  beforeEach(() => {
    clearTestEnv();
    _resetForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();

    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_OPENROUTER_API_KEY = "test-key";
    process.env.AI_OPENROUTER_MODEL = "vendor/global:free";
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    restoreTestEnv();
  });

  it("names the fallback model in the request and logs it when it answers", async () => {
    process.env.AI_OPENROUTER_FALLBACK_MODEL = "vendor/backup";
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    const choices = [{ delta: { content: "hi" }, message: { content: "hi" } }];
    const payload = { model: "vendor/backup-20260604", choices, usage };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(errorResponse(200, payload))
      .mockResolvedValueOnce(streamResponse([payload]));
    vi.stubGlobal("fetch", fetchMock);

    await generateAiText({ ...BASIC_REQUEST, route: "command" });
    for await (const chunk of streamAiText({ ...BASIC_REQUEST, route: "chat" })) {
      expect(chunk).toBe("hi");
    }

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls) {
      expect(JSON.parse(init.body)).toMatchObject({
        model: "vendor/global:free",
        models: ["vendor/backup"],
      });
    }
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines.filter((line) => line.includes("deployment=vendor/backup-20260604"))).toHaveLength(2);
  });

  it("drops a fallback OpenRouter does not know and keeps the primary", async () => {
    process.env.AI_OPENROUTER_FALLBACK_MODEL = "vendor/typo";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(errorResponse(400, {
        error: { message: "vendor/typo is not a valid model ID", code: 400 },
      }))
      .mockImplementation(async () => okResponse("hi"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(generateAiText({ ...BASIC_REQUEST, route: "chat" })).resolves.toBe("hi");
    await expect(generateAiText({ ...BASIC_REQUEST, route: "chat" })).resolves.toBe("hi");

    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies.map((body) => body.models)).toEqual([["vendor/typo"], undefined, undefined]);
    expect(bodies.map((body) => body.model)).toEqual(Array(3).fill("vendor/global:free"));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("AI_OPENROUTER_FALLBACK_MODEL=vendor/typo");
    // Requests go without it from here on, so it no longer lifts the free limits.
    expect(hasPaidOpenRouterFallback()).toBe(false);
  });

  it("still fails when the primary itself is unknown", async () => {
    process.env.AI_OPENROUTER_FALLBACK_MODEL = "vendor/backup";
    const fetchMock = vi.fn(async () => errorResponse(400, {
      error: { message: "vendor/global:free is not a valid model ID", code: 400 },
    }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(generateAiText(BASIC_REQUEST)).rejects.toThrow("is not a valid model ID");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("probes the configured model without the fallback", async () => {
    process.env.AI_OPENROUTER_FALLBACK_MODEL = "vendor/backup";
    const fetchMock = vi.fn().mockResolvedValue(okResponse("pong"));
    vi.stubGlobal("fetch", fetchMock);
    await generateAiText({ ...BASIC_REQUEST, route: "probe" });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty("models");
  });

  it.each([undefined, " ", "vendor/global:free"])(
    "sends no fallback list when the fallback is %j",
    async (fallback) => {
      if (fallback !== undefined) process.env.AI_OPENROUTER_FALLBACK_MODEL = fallback;
      const fetchMock = vi.fn().mockResolvedValue(okResponse("hi"));
      vi.stubGlobal("fetch", fetchMock);
      await generateAiText(BASIC_REQUEST);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty("models");
    },
  );

  it("survives an abort between two chunks, when the fetch has already errored the body", async () => {
    // A timeout or a closed page can abort while the route holds a chunk: no
    // read is pending and nothing else observes the failure of `reader.cancel()`.
    const event = `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
            controller.enqueue(new TextEncoder().encode(event));
          },
        }),
        { status: 200 },
      )));
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const abort = new AbortController();
      for await (const chunk of streamAiText({ ...BASIC_REQUEST, signal: abort.signal })) {
        expect(chunk).toBe("hi");
        abort.abort(new Error("stopped"));
        break;
      }
      await new Promise((settled) => setTimeout(settled, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("closes the provider request when the consumer stops early", async () => {
    const cancel = vi.fn();
    const event = `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode(event)),
      cancel,
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status: 200 })));
    for await (const chunk of streamAiText(BASIC_REQUEST)) {
      expect(chunk).toBe("hi");
      break;
    }
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("sends an OpenAI-compatible body with the legacy max_tokens spelling", async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse("ok"));
    vi.stubGlobal("fetch", fetchMock);

    const result = await generateAiText({ ...BASIC_REQUEST, route: "command" });

    expect(result).toBe("ok");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("vendor/global:free");
    expect(body.max_tokens).toBe(64);
    expect(body.max_completion_tokens).toBeUndefined();
    // The effort travels in OpenRouter's `reasoning` object, never as the
    // OpenAI top-level field; a prompt cache key is an Azure-only field.
    expect(body.reasoning).toEqual({ effort: "low" });
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.temperature).toBe(0);
    expect(body.prompt_cache_key).toBeUndefined();
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer test-key");
  });

  it("sends the request's temperature and 0 when it has none", async () => {
    const fetchMock = vi.fn().mockImplementation(() => okResponse("ok"));
    vi.stubGlobal("fetch", fetchMock);

    await generateAiText({ ...BASIC_REQUEST, route: "scenario", temperature: 0.9 });
    await generateAiText({ ...BASIC_REQUEST, route: "chat" });

    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).temperature).toBe(0.9);
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).temperature).toBe(0);
  });

  it("does not retry under the other max-tokens spelling when the field is named in an error", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      errorResponse(400, { error: { message: "max_tokens is not supported for this model" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(generateAiText({ ...BASIC_REQUEST, route: "command" })).rejects.toThrow(
      /OpenRouter request failed \(400\)/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("resolves the model slug route-specific first, then command, then global", async () => {
    process.env.AI_OPENROUTER_MODEL_CHAT = "vendor/chat:free";
    process.env.AI_OPENROUTER_MODEL_COMMAND = "vendor/command:free";

    const fetchMock = vi.fn().mockImplementation(() => okResponse("ok"));
    vi.stubGlobal("fetch", fetchMock);

    await generateAiText({ ...BASIC_REQUEST, route: "chat" });
    await generateAiText({ ...BASIC_REQUEST, route: "command" });
    // scenario and probe are one-shot calls shaped like command simulation, so
    // they fall through to the command slug rather than needing their own.
    await generateAiText({ ...BASIC_REQUEST, route: "scenario" });
    await generateAiText({ ...BASIC_REQUEST, route: "probe" });

    delete process.env.AI_OPENROUTER_MODEL_COMMAND;
    await generateAiText({ ...BASIC_REQUEST, route: "scenario" });

    const models = fetchMock.mock.calls.map(
      (call) => JSON.parse(String((call[1] as RequestInit).body)).model,
    );
    expect(models).toEqual([
      "vendor/chat:free",
      "vendor/command:free",
      "vendor/command:free",
      "vendor/command:free",
      "vendor/global:free",
    ]);
  });

  it("sends the attribution headers only when configured, and never with control characters", async () => {
    const fetchMock = vi.fn().mockImplementation(() => okResponse("ok"));
    vi.stubGlobal("fetch", fetchMock);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await generateAiText({ ...BASIC_REQUEST, route: "command" });
    const bare = (fetchMock.mock.calls[0]?.[1] as RequestInit).headers as Record<string, string>;
    expect(bare["http-referer"]).toBeUndefined();
    expect(bare["x-title"]).toBeUndefined();

    process.env.AI_OPENROUTER_SITE_URL = "https://example.test";
    process.env.AI_OPENROUTER_APP_TITLE = "SRE Simulator";
    await generateAiText({ ...BASIC_REQUEST, route: "command" });
    const configured = (fetchMock.mock.calls[1]?.[1] as RequestInit).headers as Record<string, string>;
    expect(configured["http-referer"]).toBe("https://example.test");
    expect(configured["x-title"]).toBe("SRE Simulator");

    // fetch throws a TypeError on a header value carrying a control character,
    // which would surface as an opaque failure on every AI call.
    process.env.AI_OPENROUTER_APP_TITLE = "SRE\nSimulator";
    await generateAiText({ ...BASIC_REQUEST, route: "command" });
    const sanitized = (fetchMock.mock.calls[2]?.[1] as RequestInit).headers as Record<string, string>;
    expect(sanitized["x-title"]).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("AI_OPENROUTER_APP_TITLE"));
  });

  it("honours AI_OPENROUTER_BASE_URL and strips its trailing slashes", async () => {
    process.env.AI_OPENROUTER_BASE_URL = "https://proxy.test/v1///";
    const fetchMock = vi.fn().mockResolvedValue(okResponse("ok"));
    vi.stubGlobal("fetch", fetchMock);

    await generateAiText({ ...BASIC_REQUEST, route: "command" });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://proxy.test/v1/chat/completions");
  });

  it("classifies HTTP 402 as an exhausted credit budget without retrying", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      errorResponse(402, { error: { message: "Insufficient credits" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const error = await generateAiText({ ...BASIC_REQUEST, route: "command" }).catch((e) => e);

    expect(error).toBeInstanceOf(AiQuotaExhaustedError);
    expect((error as AiQuotaExhaustedError).scope).toBe("credits");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the message", { message: "Key limit exceeded (daily limit). Manage it using https://openrouter.ai/settings/keys", code: 403 }],
    ["limit_source", { message: "Forbidden", code: 403, metadata: { limit_source: "openrouter_key_limit" } }],
  ])("classifies a 403 for a spent key limit, told by %s, as exhausted without retrying", async (_name, body) => {
    const fetchMock = vi.fn().mockResolvedValue(errorResponse(403, { error: body }));
    vi.stubGlobal("fetch", fetchMock);

    const error = await generateAiText({ ...BASIC_REQUEST, route: "command" }).catch((e) => e);

    expect(error).toBeInstanceOf(AiQuotaExhaustedError);
    expect((error as AiQuotaExhaustedError).scope).toBe("credits");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["moderation that quotes the player", { message: "Input was flagged", code: 403, metadata: { reasons: ["x"], flagged_input: "Key limit exceeded" } }],
    ["a missing permission", { message: "Forbidden", code: 403, metadata: null }],
  ])("keeps a 403 for %s an ordinary error", async (_name, body) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(errorResponse(403, { error: body })));

    const error = await generateAiText({ ...BASIC_REQUEST, route: "command" }).catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AiQuotaExhaustedError);
  });

  it("classifies a day-scoped 429 as exhausted and skips the retry budget", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      errorResponse(
        429,
        {
          error: {
            message: "Rate limit exceeded: free-models-per-day",
            metadata: { error_type: "rate_limit_exceeded", headers: {} },
          },
        },
        // A Retry-After the length of a day is exactly what the retry loop must
        // not sleep through.
        { "retry-after": "86400" },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const error = await generateAiText({ ...BASIC_REQUEST, route: "command" }).catch((e) => e);

    expect(error).toBeInstanceOf(AiQuotaExhaustedError);
    expect((error as AiQuotaExhaustedError).scope).toBe("daily");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the per-minute 429 on the ordinary retry path", async () => {
    const perMinute = () =>
      errorResponse(
        429,
        {
          error: {
            message: "Rate limit exceeded: 20 requests per minute",
            metadata: { error_type: "rate_limit_exceeded" },
          },
        },
        IMMEDIATE_RETRY,
      );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(perMinute())
      .mockResolvedValue(okResponse("ok"));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await generateAiText({ ...BASIC_REQUEST, route: "command" });

    expect(result).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("exhausts the retry budget on a repeated per-minute 429 without calling it a quota failure", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      errorResponse(
        429,
        { error: { message: "Rate limit exceeded: 20 requests per minute" } },
        IMMEDIATE_RETRY,
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const error = await generateAiText({ ...BASIC_REQUEST, route: "command" }).catch((e) => e);

    expect(error).toBeInstanceOf(AiThrottledError);
    expect(error).not.toBeInstanceOf(AiQuotaExhaustedError);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("classifies an in-band mid-stream error, which arrives after HTTP 200", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      streamResponse([
        {
          error: {
            code: 429,
            message: "Rate limit exceeded: free-models-per-day",
            metadata: { error_type: "rate_limit_exceeded" },
          },
        },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const stream = streamAiText({ ...BASIC_REQUEST, route: "chat" });
    const error = await (async () => {
      try {
        for await (const _chunk of stream) {
          void _chunk;
        }
        return null;
      } catch (e) {
        return e;
      }
    })();

    expect(error).toBeInstanceOf(AiQuotaExhaustedError);
    expect((error as AiQuotaExhaustedError).scope).toBe("daily");
  });

  it("yields the partial answer and then throws, so the route can end the game", async () => {
    // Swallowing this error would end a capped stream with a bare `[DONE]`,
    // which looks like a complete answer.
    const fetchMock = vi.fn().mockImplementation(() =>
      streamResponse([
        { choices: [{ delta: { content: "partial" } }] },
        { error: { code: 429, message: "free-models-per-day limit reached" } },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const chunks: string[] = [];
    const error = await (async () => {
      try {
        for await (const chunk of streamAiText({ ...BASIC_REQUEST, route: "chat" })) {
          if (typeof chunk === "string") chunks.push(chunk);
        }
        return null;
      } catch (e) {
        return e;
      }
    })();

    expect(chunks.join("")).toBe("partial");
    expect(error).toBeInstanceOf(AiQuotaExhaustedError);
    expect((error as AiQuotaExhaustedError).scope).toBe("daily");
  });

  it("still ends a non-quota truncation quietly, keeping the partial answer", async () => {
    // The quiet return is the right answer for a truncation the player can do
    // nothing about, and it is the only behaviour the Azure path has -- Azure
    // classifies nothing but DeploymentNotFound, so nothing it sees mid-stream
    // can reach the throw above.
    const fetchMock = vi.fn().mockImplementation(() =>
      streamResponse([
        { choices: [{ delta: { content: "partial" } }] },
        { error: { code: 500, message: "upstream provider hung up" } },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const chunks: string[] = [];
    for await (const chunk of streamAiText({ ...BASIC_REQUEST, route: "chat" })) {
      if (typeof chunk === "string") chunks.push(chunk);
    }

    expect(chunks.join("")).toBe("partial");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("OpenRouter"));
  });

  it("resolves the effort from AI_REASONING_EFFORT_<ROUTE> before the global", async () => {
    process.env.AI_REASONING_EFFORT = "high";
    const fetchMock = vi.fn().mockImplementation(() => okResponse("ok"));
    vi.stubGlobal("fetch", fetchMock);

    await generateAiText({ ...BASIC_REQUEST, route: "chat" });
    process.env.AI_REASONING_EFFORT_CHAT = "low";
    await generateAiText({ ...BASIC_REQUEST, route: "chat" });

    const bodies = fetchMock.mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: "high" }, { effort: "low" }]);
  });

  it("sends an explicit none so a hybrid model does not reason", async () => {
    process.env.AI_REASONING_EFFORT_COMMAND = "none";
    const fetchMock = vi.fn().mockImplementation(() => okResponse("ok"));
    vi.stubGlobal("fetch", fetchMock);

    await generateAiText({ ...BASIC_REQUEST, route: "command" });

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.reasoning).toEqual({ effort: "none" });
  });

  it("defaults the scenario route to low and lets AI_REASONING_EFFORT_SCENARIO override it", async () => {
    process.env.AI_REASONING_EFFORT = "high";
    const fetchMock = vi.fn().mockImplementation(() => okResponse("ok"));
    vi.stubGlobal("fetch", fetchMock);

    await generateAiText({ ...BASIC_REQUEST, route: "scenario" });
    process.env.AI_REASONING_EFFORT_SCENARIO = "none";
    await generateAiText({ ...BASIC_REQUEST, route: "scenario" });

    const bodies = fetchMock.mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: "low" }, { effort: "none" }]);
  });

  it("lowers the effort on the reasoning-exhausted retry", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ finish_reason: "length", message: { content: "" } }],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 64,
              total_tokens: 74,
              completion_tokens_details: { reasoning_tokens: 64 },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(okResponse("recovered"));
    vi.stubGlobal("fetch", fetchMock);

    const result = await generateAiText({ ...BASIC_REQUEST, route: "chat" });

    expect(result).toBe("recovered");
    const bodies = fetchMock.mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: "medium" }, { effort: "low" }]);
  });

  it("lowers the effort on the reasoning-exhausted retry of a stream", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        streamResponse([
          {
            choices: [{ delta: {}, finish_reason: "length" }],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 64,
              total_tokens: 74,
              completion_tokens_details: { reasoning_tokens: 64 },
            },
          },
        ]),
      )
      .mockResolvedValueOnce(
        streamResponse([{ choices: [{ delta: { content: "recovered" }, finish_reason: "stop" }] }]),
      );
    vi.stubGlobal("fetch", fetchMock);

    const chunks: string[] = [];
    for await (const chunk of streamAiText({ ...BASIC_REQUEST, route: "chat" })) {
      if (typeof chunk === "string") chunks.push(chunk);
    }

    expect(chunks.join("")).toBe("recovered");
    const bodies = fetchMock.mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: "medium" }, { effort: "low" }]);
  });

  it("drops `reasoning` for a slug whose upstream rejects it, and remembers that", async () => {
    // A slug of its own: the rejection is cached per process, per slug.
    process.env.AI_OPENROUTER_MODEL = "vendor/strict-upstream:free";
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        errorResponse(400, { error: { message: "Unsupported parameter: reasoning" } }),
      )
      .mockImplementation(() => okResponse("ok"));
    vi.stubGlobal("fetch", fetchMock);

    expect(await generateAiText({ ...BASIC_REQUEST, route: "chat" })).toBe("ok");
    expect(await generateAiText({ ...BASIC_REQUEST, route: "chat" })).toBe("ok");

    const bodies = fetchMock.mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: "medium" }, undefined, undefined]);
  });

  it("answers from a model that refuses only none, and still sends it the other efforts", async () => {
    process.env.AI_OPENROUTER_MODEL = "vendor/always-reasons";
    process.env.AI_REASONING_EFFORT_SCENARIO = "none";
    process.env.AI_REASONING_EFFORT_COMMAND = "low";
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(errorResponse(400, {
        error: { message: "Reasoning is mandatory for this endpoint and cannot be disabled.", code: 400 },
      }))
      .mockImplementation(async () => okResponse("NAME   READY"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(generateAiText({ ...BASIC_REQUEST, route: "scenario" })).resolves.toBe("NAME   READY");
    await generateAiText({ ...BASIC_REQUEST, route: "command" });

    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: "none" }, undefined, { effort: "low" }]);
  });

  it("drops `reasoning` once when a stream rejects it in-band before any text", async () => {
    process.env.AI_OPENROUTER_MODEL = "vendor/strict-stream:free";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        streamResponse([{ error: { code: 400, message: "Unsupported parameter: reasoning" } }]),
      )
      .mockImplementation(() =>
        streamResponse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]),
      );
    vi.stubGlobal("fetch", fetchMock);

    const collect = async () => {
      const chunks: string[] = [];
      for await (const chunk of streamAiText({ ...BASIC_REQUEST, route: "chat" })) {
        if (typeof chunk === "string") chunks.push(chunk);
      }
      return chunks.join("");
    };

    expect(await collect()).toBe("ok");
    expect(await collect()).toBe("ok");

    const bodies = fetchMock.mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: "medium" }, undefined, undefined]);
  });

  it("keeps `reasoning` dropped across a per-minute 429 backoff after a rejection", async () => {
    process.env.AI_OPENROUTER_MODEL = "vendor/reject-then-throttle:free";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        errorResponse(400, { error: { message: "Unsupported parameter: reasoning" } }),
      )
      .mockResolvedValueOnce(
        errorResponse(429, { error: { message: "Rate limit exceeded: 20 per minute" } }, IMMEDIATE_RETRY),
      )
      .mockResolvedValueOnce(okResponse("ok"));
    vi.stubGlobal("fetch", fetchMock);

    expect(await generateAiText({ ...BASIC_REQUEST, route: "chat" })).toBe("ok");

    const bodies = fetchMock.mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: "medium" }, undefined, undefined]);
  });

  it("recognises an in-band rejection wrapped in error.metadata.raw", async () => {
    process.env.AI_OPENROUTER_MODEL = "vendor/wrapped-reject:free";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        streamResponse([
          {
            error: {
              code: 400,
              message: "Provider returned error",
              metadata: {
                provider_name: "Upstream",
                raw: JSON.stringify({ error: { message: "Unsupported parameter: reasoning" } }),
              },
            },
          },
        ]),
      )
      .mockImplementation(() =>
        streamResponse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]),
      );
    vi.stubGlobal("fetch", fetchMock);

    const chunks: string[] = [];
    for await (const chunk of streamAiText({ ...BASIC_REQUEST, route: "chat" })) {
      if (typeof chunk === "string") chunks.push(chunk);
    }

    expect(chunks.join("")).toBe("ok");
    const bodies = fetchMock.mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: "medium" }, undefined]);
  });

  it("does not mistake a rejection that only mentions reasoning for a rejection of it", async () => {
    process.env.AI_OPENROUTER_MODEL = "vendor/rejects-temperature:free";
    const fetchMock = vi.fn().mockImplementation(() =>
      errorResponse(400, {
        error: { message: "Unsupported parameter: temperature for reasoning models" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(generateAiText({ ...BASIC_REQUEST, route: "chat" })).rejects.toThrow(
      /OpenRouter request failed \(400\)/,
    );
    await expect(generateAiText({ ...BASIC_REQUEST, route: "chat" })).rejects.toThrow();

    // No retry without `reasoning`, and nothing cached against the slug.
    const bodies = fetchMock.mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: "medium" }, { effort: "medium" }]);
  });

  it("does not mistake a wrapped in-band rejection that only mentions reasoning", async () => {
    process.env.AI_OPENROUTER_MODEL = "vendor/rejects-temperature-stream:free";
    const fetchMock = vi.fn().mockImplementation(() =>
      streamResponse([
        {
          error: {
            code: 400,
            message: "Provider returned error",
            metadata: {
              raw: JSON.stringify({
                error: { message: "Unsupported parameter: temperature for reasoning models" },
              }),
            },
          },
        },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const drain = async () => {
      for await (const chunk of streamAiText({ ...BASIC_REQUEST, route: "chat" })) void chunk;
    };
    await expect(drain()).rejects.toThrow(/Provider returned error/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("recognises a rejection that names reasoning as the error's param", async () => {
    process.env.AI_OPENROUTER_MODEL = "vendor/rejects-by-param:free";
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        errorResponse(400, {
          error: { message: "Unsupported parameter", param: "reasoning", code: "unsupported_parameter" },
        }),
      )
      .mockImplementation(() => okResponse("ok"));
    vi.stubGlobal("fetch", fetchMock);

    expect(await generateAiText({ ...BASIC_REQUEST, route: "chat" })).toBe("ok");
    const bodies = fetchMock.mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
    expect(bodies.map((body) => body.reasoning)).toEqual([{ effort: "medium" }, undefined]);
  });

  it("keeps the partial answer when an in-band reasoning rejection follows streamed text", async () => {
    process.env.AI_OPENROUTER_MODEL = "vendor/late-reject:free";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi.fn().mockImplementation(() =>
      streamResponse([
        { choices: [{ delta: { content: "partial" } }] },
        { error: { code: 400, message: "Unsupported parameter: reasoning" } },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const chunks: unknown[] = [];
    for await (const chunk of streamAiText({ ...BASIC_REQUEST, route: "chat" })) chunks.push(chunk);

    expect(chunks).toEqual(["partial", new AiStreamCutOffEvent()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("stream ended early"));
  });
});

describe("azure openai is unaffected by the openrouter throttle classifier", () => {
  beforeEach(() => {
    clearTestEnv();
    _resetForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();

    process.env.AI_PROVIDER = "azure-openai";
    process.env.AI_MODEL = "gpt-5.2";
    process.env.AI_AZURE_OPENAI_ENDPOINT = "https://example.openai.azure.com";
    process.env.AI_AZURE_OPENAI_API_KEY = "test-key";
    process.env.AI_AZURE_OPENAI_DEPLOYMENT = "gpt-5.2";
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    restoreTestEnv();
  });

  it("retries a 429 whose body reads like a daily cap instead of classifying it", async () => {
    // Azure does not set inspectThrottleBody, so the 429 body is never read and
    // the retry path stays byte-identical to its pre-OpenRouter behaviour.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        errorResponse(
          429,
          { error: { message: "free-models-per-day", metadata: { error_type: "rate_limit_exceeded" } } },
          IMMEDIATE_RETRY,
        ),
      )
      .mockResolvedValue(okResponse("ok"));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await generateAiText({ ...BASIC_REQUEST, route: "command" });

    expect(result).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("keep-alive warmups and a shared account-wide budget", () => {
  // `warmupAiModel` keeps a module-level cooldown timestamp, so each case gets
  // a fresh module graph rather than a reset seam exported only for tests.
  async function freshWarmup(): Promise<(route?: "chat" | "command") => void> {
    vi.resetModules();
    const runtime = await import("../ai-runtime");
    return runtime.warmupAiModel;
  }

  beforeEach(() => {
    clearTestEnv();
    _resetForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    restoreTestEnv();
  });

  it("does not warm up OpenRouter, whose quota is account-wide and daily", async () => {
    // `/api/scenario` fires a warmup on every catalog-served scenario -- the
    // one path that needs no model at all. On a 50/day free tier that is the
    // whole budget spent on requests no player ever sees, and it happens
    // outside the Express middleware that accounts for the budget.
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_OPENROUTER_API_KEY = "test-key";
    process.env.AI_OPENROUTER_MODEL = "vendor/global:free";
    const fetchMock = vi.fn().mockImplementation(() => okResponse("ping"));
    vi.stubGlobal("fetch", fetchMock);

    (await freshWarmup())("chat");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still warms up Azure, where the request buys latency and spends nothing shared", async () => {
    process.env.AI_PROVIDER = "azure-openai";
    process.env.AI_MODEL = "gpt-5.2";
    process.env.AI_AZURE_OPENAI_ENDPOINT = "https://example.openai.azure.com";
    process.env.AI_AZURE_OPENAI_API_KEY = "test-key";
    process.env.AI_AZURE_OPENAI_DEPLOYMENT = "gpt-5.2";
    const fetchMock = vi.fn().mockImplementation(() => okResponse("ping"));
    vi.stubGlobal("fetch", fetchMock);

    (await freshWarmup())("chat");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops warming up Azure once the operator says the account is capped", async () => {
    // `warmupCostsSharedQuota` is a property of the provider; this is the
    // operator saying the same thing about their own account, and it is
    // accepted on every provider. A warmup is fire-and-forget by design --
    // nothing in it can be refused -- so it cannot be routed through the
    // budget the way a route is, and charging it would let a keep-alive ping
    // spend the slot a player's next request needed.
    process.env.AI_PROVIDER = "azure-openai";
    process.env.AI_MODEL = "gpt-5.2";
    process.env.AI_AZURE_OPENAI_ENDPOINT = "https://example.openai.azure.com";
    process.env.AI_AZURE_OPENAI_API_KEY = "test-key";
    process.env.AI_AZURE_OPENAI_DEPLOYMENT = "gpt-5.2";
    process.env.AI_GLOBAL_BUDGET_ENABLED = "true";
    const fetchMock = vi.fn().mockImplementation(() => okResponse("ping"));
    vi.stubGlobal("fetch", fetchMock);

    (await freshWarmup())("chat");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("the account's own free-tier counter", () => {
  // The result is cached in a module-level variable, so each case needs a
  // fresh module graph rather than a reset seam exported only for tests.
  async function freshKeyStatus(): Promise<
    typeof import("./openrouter")["fetchOpenRouterKeyStatus"]
  > {
    vi.resetModules();
    return (await import("./openrouter")).fetchOpenRouterKeyStatus;
  }

  function keyResponse(data: unknown): Response {
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  beforeEach(() => {
    clearTestEnv();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    process.env.AI_OPENROUTER_API_KEY = "test-key";
  });

  afterAll(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    restoreTestEnv();
  });

  it("reads the nested counter object the endpoint actually returns", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() =>
      keyResponse({
        label: "sk-or-v1-...",
        limit_remaining: 18.42,
        free_model_daily_requests: { used: 60, limit: 1000, remaining: 940 },
      }),
    ));

    await expect((await freshKeyStatus())()).resolves.toEqual({
      dailyLimit: 1000,
      dailyRemaining: 940,
    });
  });

  it("stays quiet rather than reporting a credit balance as a request count", async () => {
    // `limit_remaining` is the nearest-looking field and it is currency. A
    // banner reading "18.42 requests left today" is worse than no banner.
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() =>
      keyResponse({ limit_remaining: 18.42, usage: 1.58 }),
    ));

    await expect((await freshKeyStatus())()).resolves.toEqual({
      dailyLimit: null,
      dailyRemaining: null,
    });
  });

  it("bounds the lookup, because a banner is not worth a hung request", async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      keyResponse({ free_model_daily_requests: { limit: 1000, remaining: 940 } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await (await freshKeyStatus())();

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal?.aborted).toBe(false);
  });

  it("shares one refresh between callers that arrive together", async () => {
    // `/api/ai/budget` is public and the banner polls it, so the instant the
    // TTL expires every concurrent visitor would otherwise open its own
    // `GET /key` -- a self-inflicted herd against the rate limit this lookup
    // exists to report on.
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn().mockImplementation(async () => {
      await gate;
      return keyResponse({ free_model_daily_requests: { limit: 1000, remaining: 940 } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const fetchKeyStatus = await freshKeyStatus();

    const inFlight = [fetchKeyStatus(), fetchKeyStatus(), fetchKeyStatus()];
    release?.();
    const results = await Promise.all(inFlight);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const result of results) {
      expect(result).toEqual({ dailyLimit: 1000, dailyRemaining: 940 });
    }
  });

  it("does not answer for one account out of the cache of another", async () => {
    // Within the TTL the cached reading is served without a request. That is
    // right for a refresh and wrong for a rotation: the two keys are two
    // accounts, and the second one has never been looked up.
    const fetchMock = vi.fn().mockImplementation(() =>
      keyResponse({ free_model_daily_requests: { limit: 1000, remaining: 940 } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const fetchKeyStatus = await freshKeyStatus();
    await fetchKeyStatus();
    await fetchKeyStatus();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    process.env.AI_OPENROUTER_API_KEY = "a-different-account";
    await fetchKeyStatus();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, second] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect((second.headers as Record<string, string>).authorization).toBe(
      "Bearer a-different-account",
    );
  });

  it("does not answer for one base URL out of the cache of another", async () => {
    // The key is only half of what selects an account: the same credential
    // against a different gateway is a different account with its own tier.
    const fetchMock = vi.fn().mockImplementation(() =>
      keyResponse({ free_model_daily_requests: { limit: 1000, remaining: 940 } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const fetchKeyStatus = await freshKeyStatus();
    await fetchKeyStatus();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    process.env.AI_OPENROUTER_BASE_URL = "https://gateway.test/v1";
    await fetchKeyStatus();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [secondUrl] = fetchMock.mock.calls[1] as [string];
    expect(secondUrl).toBe("https://gateway.test/v1/key");
  });

  it("does not hand a refresh opened on one account to a caller on another", async () => {
    // The coalescing above is what makes this reachable: a rotation during a
    // slow lookup would otherwise be answered by the request already in the
    // air, which is asking the wrong account.
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn().mockImplementation(async () => {
      await gate;
      return keyResponse({ free_model_daily_requests: { limit: 1000, remaining: 940 } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const fetchKeyStatus = await freshKeyStatus();

    const first = fetchKeyStatus();
    process.env.AI_OPENROUTER_API_KEY = "a-different-account";
    const second = fetchKeyStatus();
    release?.();
    await Promise.all([first, second]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never throws, whatever the lookup does", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network unreachable")));

    await expect((await freshKeyStatus())()).resolves.toBeNull();
  });
});

describe("the quota cache's own shape", () => {
  // The account identity is the API key, in plaintext, and the review that
  // asked for it to be digested named diagnostic dumps as the exposure. It is
  // not digested -- a digest is what CodeQL blocked the merge on -- so the
  // hazard is closed structurally instead: the identity lives *beside* the
  // cache entry, never on it, so the objects a debug line would print carry a
  // timestamp and two numbers and nothing else.
  //
  // That is a property of a declaration, and a declaration is exactly the kind
  // of thing a later change reverts without noticing. Reading it back out of
  // the source is what keeps it true.
  const source = readFileSync(
    // Vitest runs from `backend/`, the convention the other source-reading
    // suites already follow.
    resolve(process.cwd(), "src/lib/ai-providers/openrouter.ts"),
    "utf8",
  );

  function declaredFields(interfaceName: string): string[] {
    const start = source.indexOf(`interface ${interfaceName} {`);
    expect(start, `no declaration for ${interfaceName}`).toBeGreaterThan(-1);
    const body = source.slice(start, source.indexOf("\n}", start));
    return [...body.matchAll(/^\s{2}(\w+)[?]?:/gm)].map((match) => match[1]);
  }

  it("keeps the credential off the entry anyone would print", () => {
    expect(declaredFields("CachedKeyStatus")).toEqual(["fetchedAtMs", "status"]);
  });

  it("keeps the credential off the in-flight record too", () => {
    // The same object under another name: before the split this was
    // `{ identity, promise }`, and it is reachable from any handler that
    // awaits the lookup.
    const declaration = /let inFlightKeyStatus:([^=]+)=/.exec(source)?.[1];
    expect(declaration, "no declaration for inFlightKeyStatus").toBeDefined();
    expect(declaration).not.toMatch(/identity/i);
  });
});
