import { chargeAiProviderRetry } from "../ai-budget";
import { getConfiguredModel } from "../ai-config";
import {
  logTokenError,
  logTokenUsage,
  summarizeProviderError,
  summarizeProviderFailure,
} from "../token-logger";
import { singleLine } from "../log-line";
import {
  RETRY_MAX_ATTEMPTS,
  raceWithAbort,
  retryDelayMs,
  sleep,
  throwIfAborted,
  toAbortError,
} from "./abort";
import {
  AiQuotaExhaustedError,
  AiReasoningExhaustedError,
  AiThrottledError,
  AiStreamCutOffEvent,
  AiToolCallEvent,
  type AiTextRequest,
  type OpenAiCompatibleTarget,
} from "./types";

interface ChatResponse {
  /** The model that answered; a provider-side fallback makes it differ from the one asked for. */
  model?: string;
  choices?: Array<{
    finish_reason?: string;
    message?: {
      content?: string | Array<{ text?: string }>;
      refusal?: string | null;
      tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  };
}

/**
 * One streamed fragment of a tool call. The first fragment of a call carries
 * its `id` and `function.name`; the arguments JSON arrives as string pieces
 * spread over any number of later fragments, matched up by `index`.
 */
interface ToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface StreamChoice {
  finish_reason?: string | null;
  delta?: {
    content?: string | Array<{ text?: string }>;
    refusal?: string | null;
    tool_calls?: ToolCallDelta[];
  };
}

// More slots than this is not a real response; it bounds what a malformed
// `index` can allocate.
const MAX_TOOL_CALL_SLOTS = 8;

/**
 * Reassembles streamed tool calls. A fragment without an `index` (some
 * OpenAI-compatible upstreams leave it out) belongs to the call its `id`
 * names, or to the newest call when it has neither. Exported for its tests.
 */
// ts-unused-exports:disable-next-line
export function createToolCallAccumulator() {
  const calls: Array<{ id?: string; name: string; args: string } | undefined> = [];
  return {
    add(deltas: ToolCallDelta[] | undefined): void {
      if (!Array.isArray(deltas)) return;
      for (const delta of deltas) {
        if (typeof delta !== "object" || delta === null) continue;
        let slot: number;
        if (typeof delta.index === "number") {
          slot = delta.index;
        } else if (typeof delta.id === "string") {
          const known = calls.findIndex((call) => call?.id === delta.id);
          slot = known >= 0 ? known : calls.length;
        } else {
          slot = Math.max(0, calls.length - 1);
        }
        if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_TOOL_CALL_SLOTS) continue;
        const call = (calls[slot] ??= { name: "", args: "" });
        if (typeof delta.id === "string" && !call.id) call.id = delta.id;
        if (typeof delta.function?.name === "string" && !call.name) {
          call.name = delta.function.name;
        }
        if (typeof delta.function?.arguments === "string") {
          call.args += delta.function.arguments;
        }
      }
    },
    /** The calls with a name, in index order, restricted to `allowed` names. */
    complete(allowed: ReadonlySet<string>): AiToolCallEvent[] {
      return calls
        .filter((call): call is { id?: string; name: string; args: string } =>
          call !== undefined && allowed.has(call.name))
        .map((call) => new AiToolCallEvent(call.name, call.args));
    },
  };
}

/**
 * The wire messages for a request. When the request offers tools, an
 * assistant turn that recorded a call to one of them goes out as the
 * provider's tool-call message followed by that tool's acknowledgement.
 */
function toWireMessages(request: AiTextRequest): Array<Record<string, unknown>> {
  const acks = new Map((request.tools ?? []).map((tool) => [tool.name, tool.ack]));
  const wire: Array<Record<string, unknown>> = [
    { role: "system", content: request.system },
  ];
  request.messages.forEach((message, index) => {
    const ack = message.toolCall ? acks.get(message.toolCall.name) : undefined;
    if (message.role !== "assistant" || !message.toolCall || ack === undefined) {
      wire.push({ role: message.role, content: message.content });
      return;
    }
    const id = `call_${index}`;
    wire.push({
      role: "assistant",
      content: message.content || null,
      tool_calls: [{
        id,
        type: "function",
        function: { name: message.toolCall.name, arguments: message.toolCall.arguments },
      }],
    });
    wire.push({ role: "tool", tool_call_id: id, content: ack });
  });
  return wire;
}

interface ChatStreamChunk {
  model?: string;
  choices?: StreamChoice[];
  usage?: ChatResponse["usage"];
  /** OpenRouter reports a mid-stream upstream failure in-band, after HTTP 200. */
  error?: { message?: string; code?: number | string };
}

type ReasoningEffort = "none" | "low" | "medium" | "high";

// "none" is sent as is, not dropped: hybrid models such as Mistral Small 4
// reason on any effort above it, and an explicit "none" also turns reasoning
// off where it is on by default. A model that cannot turn it off rejects the
// value, and the rejection path below retries without the field.
const VALID_REASONING_EFFORTS = new Set<string>(["none", "low", "medium", "high"]);

function validReasoningEffort(raw: string | undefined): ReasoningEffort {
  const normalized = raw?.trim().toLowerCase();
  if (normalized && VALID_REASONING_EFFORTS.has(normalized)) {
    return normalized as ReasoningEffort;
  }
  return "medium";
}

/**
 * Resolve the reasoning effort for a request, most specific first:
 * 1. internal retry override (e.g. reasoning-exhausted fallback, warmup)
 * 2. route-specific env `AI_REASONING_EFFORT_<ROUTE>`
 * 3. code default of "low" for the command and scenario routes — both format a
 *    fixed output shape rather than reason, so reasoning models (gpt-5.x/
 *    o-series) should return within the route timeout instead of burning the
 *    budget on reasoning and falling back to the mock or the catalog.
 * 4. global env `AI_REASONING_EFFORT` (defaults to "medium" via validReasoningEffort)
 */
function resolveReasoningEffortSetting(request: AiTextRequest): string | undefined {
  if (request._reasoningEffortOverride) return request._reasoningEffortOverride;
  const route = request.route;
  if (route) {
    const routeEnv = process.env[`AI_REASONING_EFFORT_${route.toUpperCase()}`]?.trim();
    if (routeEnv) return routeEnv;
    if (route === "command" || route === "scenario") return "low";
  }
  return process.env.AI_REASONING_EFFORT;
}

function hasRejectionPhrase(normalized: string): boolean {
  return (
    normalized.includes("unrecognized request argument") ||
    normalized.includes("unknown parameter") ||
    normalized.includes("unsupported")
  );
}

// `reasoning` named as the rejected parameter: straight after the rejection
// phrase, or as the error's `param`. Quotes may be JSON-escaped, at any depth,
// when the upstream error is nested in `metadata.raw`.
const REASONING_NAMED_AFTER_PHRASE =
  /(?:unrecognized request argument(?: supplied)?|unknown parameter|unsupported parameter)s?[\s:'"`\\]*reasoning(?:\.effort)?(?![\w-])/;
// OpenRouter's answer to "none" for a model that always reasons.
const REASONING_MANDATORY = /reasoning is mandatory/;
const REASONING_AS_PARAM = /[\\]*"param[\\]*"\s*:\s*[\\]*"reasoning(?:\.effort)?[\\]*"/;

function isReasoningEffortRejection(target: OpenAiCompatibleTarget, errorText: string): boolean {
  const normalized = errorText.toLowerCase();
  if ((target.reasoningEffortField ?? "reasoning_effort") === "reasoning_effort") {
    return normalized.includes("reasoning_effort") && hasRejectionPhrase(normalized);
  }
  // `reasoning` on its own also turns up in unrelated rejections, such as
  // "Unsupported parameter: temperature for reasoning models", so it has to be
  // the parameter the error names.
  return (
    REASONING_NAMED_AFTER_PHRASE.test(normalized) ||
    REASONING_MANDATORY.test(normalized) ||
    (REASONING_AS_PARAM.test(normalized) && hasRejectionPhrase(normalized))
  );
}

/** A model that only refuses "none" still takes the other efforts: nothing to remember for its next requests. */
function rememberReasoningEffortRejection(target: OpenAiCompatibleTarget, errorText: string): void {
  if (!REASONING_MANDATORY.test(errorText.toLowerCase())) target.onReasoningEffortRejected?.();
}

function extractOpenAiCompatibleTextContent(
  content: string | Array<{ text?: string }> | undefined,
): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("");
  }
  return "";
}

async function runOpenAiCompatibleRequest(
  target: OpenAiCompatibleTarget,
  request: AiTextRequest,
  maxTokensField: "max_tokens" | "max_completion_tokens",
  includeReasoningEffort: boolean,
  stream: boolean,
): Promise<Response> {
  throwIfAborted(request.signal);
  const reasoningEffort = includeReasoningEffort
    ? validReasoningEffort(resolveReasoningEffortSetting(request))
    : undefined;
  const effortField = target.reasoningEffortField ?? "reasoning_effort";
  // OpenAI reasoning models reject a non-default temperature, so the top-level
  // field travels without one. OpenRouter drops any parameter the routed model
  // does not support, so it keeps the temperature (0 unless the request asks
  // for another) for the non-reasoning models a slug may point at.
  const omitTemperature = includeReasoningEffort && effortField === "reasoning_effort";
  let effortBody: Record<string, unknown> = {};
  if (reasoningEffort) {
    effortBody = effortField === "reasoning.effort"
      ? { reasoning: { effort: reasoningEffort } }
      : { reasoning_effort: reasoningEffort };
  }

  // Tools travel with a streamed request and with a forced call
  // (callOpenAiCompatibleToolCall); callOpenAiCompatible reads the reply text
  // alone and has no use for one.
  const forcedTool = typeof request.toolChoice === "object" ? request.toolChoice.name : undefined;
  const tools = (stream || forcedTool) && request.tools?.length ? request.tools : undefined;
  let toolChoice: unknown = request.toolChoice;
  if (forcedTool) toolChoice = { type: "function", function: { name: forcedTool } };
  const body: Record<string, unknown> = {
    ...(target.modelField ? { [target.modelField]: target.modelValue } : {}),
    ...(target.providerFallbackModels?.length ? { models: target.providerFallbackModels } : {}),
    messages: toWireMessages({ ...request, tools }),
    ...(omitTemperature ? {} : { temperature: request.temperature ?? 0 }),
    ...effortBody,
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    // OpenRouter validates the tool schema on every request that carries
    // tool messages, so the tools go out again with `tool_choice: "none"`.
    ...(tools
      ? {
          tools: tools.map((tool) => ({
            type: "function",
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            },
          })),
          ...(toolChoice ? { tool_choice: toolChoice } : {}),
        }
      : {}),
    [maxTokensField]: request.maxTokens,
  };

  if (request.cacheKey && target.supportsPromptCacheKey) {
    body.prompt_cache_key = request.cacheKey;
  }

  // Every send goes through here, including each 429 backoff attempt, the
  // max_tokens-spelling fallback, the missing-deployment fallback and the
  // reasoning retry that re-enters from ai-runtime. The route paid for the
  // first one before it called the provider; anything beyond that is a
  // request the shared budget has not seen, so it is charged here rather than
  // at any one of the four sites that can cause it.
  const sent = (request._providerRequestCount ?? 0) + 1;
  if (sent > 1 && request.singleAttempt) {
    // Refused before anything is sent or charged: the one request this call
    // paid for has been made.
    throw new Error(`${target.providerLabel} single-attempt request would need a resend`);
  }
  request._providerRequestCount = sent;
  if (sent > 1) {
    await chargeAiProviderRetry({ viewerKey: request.budgetViewerKey });
  }

  return fetch(target.url, {
    method: "POST",
    headers: {
      ...target.headers,
      accept: stream ? "text/event-stream" : "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: request.signal,
  });
}

async function executeOpenAiCompatibleRequest(
  target: OpenAiCompatibleTarget,
  request: AiTextRequest,
  stream: boolean,
): Promise<{ response: Response; sentReasoningEffort: boolean }> {
  throwIfAborted(request.signal);
  let maxTokensField = target.maxTokensField;
  let includeReasoningEffort = target.supportsReasoningEffort;
  // Each spelling is tried at most once. Without this a provider whose error
  // text names both fields — "max_tokens is not supported, use
  // max_completion_tokens" — would flip between them forever, since neither
  // branch below bounds its own retries.
  const attemptedMaxTokensFields = new Set<string>([maxTokensField]);

  while (true) {
    const response = await runOpenAiCompatibleRequest(
      target, request, maxTokensField, includeReasoningEffort, stream,
    );

    if (response.ok || response.status === 429) {
      return { response, sentReasoningEffort: includeReasoningEffort };
    }

    const details = await response.text();

    if (includeReasoningEffort && isReasoningEffortRejection(target, details)) {
      rememberReasoningEffortRejection(target, details);
      includeReasoningEffort = false;
      continue;
    }

    if (target.allowMaxTokensFieldFallback) {
      const other = maxTokensField === "max_completion_tokens"
        ? "max_tokens"
        : "max_completion_tokens";
      if (details.includes(maxTokensField) && !attemptedMaxTokensFields.has(other)) {
        attemptedMaxTokensFields.add(other);
        maxTokensField = other;
        continue;
      }
    }

    const classified = target.classifyFailure?.(response.status, details);
    if (classified) throw classified;

    if (request.route) {
      logTokenError(request.route, summarizeProviderFailure(response.status, details));
    }
    throw new Error(
      `${target.providerLabel} request failed (${response.status}): ${details}`
    );
  }
}

async function requestOpenAiCompatibleResponse(
  initialTarget: OpenAiCompatibleTarget,
  request: AiTextRequest,
  stream = false,
): Promise<{
  response: Response;
  target: OpenAiCompatibleTarget;
  latencyStartMs: number;
  sentReasoningEffort: boolean;
}> {
  throwIfAborted(request.signal);
  const latencyStartMs = Date.now();
  let target = initialTarget;
  let consumedFallback = false;

  let response: Response | undefined;
  let sentReasoningEffort = false;

  outer: while (true) {
    for (let attempt = 0; attempt < RETRY_MAX_ATTEMPTS; attempt++) {
      try {
        ({ response, sentReasoningEffort } =
          await executeOpenAiCompatibleRequest(target, request, stream));
        // A rejected effort stays dropped for the 429 backoff attempts below,
        // which would otherwise rebuild the body from the original target.
        if (target.supportsReasoningEffort && !sentReasoningEffort) {
          target = { ...target, supportsReasoningEffort: false };
        }
      } catch (error) {
        if (
          !consumedFallback &&
          target.fallbackTarget &&
          target.isFallbackTrigger?.(error)
        ) {
          const noun = target.modelNoun ?? "model";
          console.warn(
            target.fallbackNotice ??
            `[ai-runtime] route-specific ${target.providerLabel} ${noun} not found (${noun}=${target.modelValue}, route=${request.route ?? "none"}); retrying once with ${noun}=${target.fallbackTarget.modelValue}`,
          );
          target = target.fallbackTarget;
          consumedFallback = true;
          continue outer;
        }
        // The class name only: Azure's DeploymentNotFound message embeds the
        // response body.
        if (request.route && target.isFallbackTrigger?.(error) && error instanceof Error) {
          logTokenError(request.route, error.name);
        }
        throw error;
      }

      if (response.status === 429) {
        // Read the body before deciding: a day-scoped cap is reported as a 429
        // and sleeping through the retry budget would burn the caller's whole
        // request timeout on a limit that resets tomorrow.
        if (target.inspectThrottleBody) {
          const throttleBody = await response.clone().text().catch(() => "");
          const classified = target.classifyFailure?.(429, throttleBody);
          if (classified) {
            if (request.route) logTokenError(request.route, classified.message);
            throw classified;
          }
        }

        if (attempt < RETRY_MAX_ATTEMPTS - 1 && !request.singleAttempt) {
          const delay = retryDelayMs(attempt, response.headers.get("retry-after"));
          const route = request.route ?? "unknown";
          console.warn(
            `[ai-runtime] 429 throttled on route=${route} attempt=${attempt + 1}/${RETRY_MAX_ATTEMPTS}, retrying in ${Math.round(delay)}ms`,
          );
          await sleep(delay, request.signal);
          continue;
        }
        if (request.route) logTokenError(request.route, "429 throttled after max retries");
        throw new AiThrottledError(
          `${target.providerLabel} is currently rate-limited. Please wait a moment and try again.`,
        );
      }

      break;
    }
    break outer;
  }

  if (!response!.ok) {
    const details = await response!.text();
    if (request.route) {
      logTokenError(request.route, summarizeProviderFailure(response!.status, details));
    }
    throw new Error(`${target.providerLabel} request failed (${response!.status}): ${details}`);
  }

  return { response: response!, target, latencyStartMs, sentReasoningEffort };
}

async function* parseOpenAiCompatibleStream(
  response: Response,
  providerLabel: string,
  signal?: AbortSignal,
): AsyncGenerator<ChatStreamChunk, void, void> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error(`${providerLabel} stream did not include a readable body`);
  }

  const decoder = new TextDecoder();
  let buffer = "";
  const onAbort = () => {
    // The same signal aborts the fetch, which errors the body first; cancel()
    // then rejects, and an unhandled rejection would end the process.
    reader.cancel(toAbortError(signal?.reason)).catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const flushBuffer = (
    rawBuffer: string,
  ): { events: ChatStreamChunk[]; remainder: string; done: boolean } => {
    const events: ChatStreamChunk[] = [];
    let remainder = rawBuffer;
    while (true) {
      const boundary = remainder.search(/\r?\n\r?\n/);
      if (boundary === -1) break;
      const rawEvent = remainder.slice(0, boundary);
      const separatorLength = remainder.startsWith("\r\n\r\n", boundary) ? 4 : 2;
      remainder = remainder.slice(boundary + separatorLength);

      const data = rawEvent
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n")
        .trim();

      if (!data) continue;
      if (data === "[DONE]") {
        return { events, remainder, done: true };
      }

      let parsed: ChatStreamChunk;
      try {
        parsed = JSON.parse(data) as ChatStreamChunk;
      } catch {
        throw new Error(`${providerLabel} SSE stream: malformed JSON chunk received`);
      }
      events.push(parsed);
    }
    return { events, remainder, done: false };
  };

  try {
    while (true) {
      throwIfAborted(signal);
      const { done, value } = await raceWithAbort(reader.read(), signal);
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const flushed = flushBuffer(buffer);
      for (const event of flushed.events) {
        yield event;
      }
      buffer = flushed.remainder;
      if (flushed.done) {
        return;
      }
    }

    buffer += decoder.decode();
    const trailing = flushBuffer(buffer);
    for (const event of trailing.events) {
      yield event;
    }
    if (trailing.done) {
      return;
    }
    throw new Error(`${providerLabel} stream ended before the completion marker`);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    // Closes the request when the consumer stops early.
    reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/**
 * The `deployment` tag. With a provider-side fallback it is the model the
 * response names, as reported: an alias or dated spelling must not pass for
 * the primary.
 */
function servedDeployment(target: OpenAiCompatibleTarget, servedModel?: string): string {
  return target.providerFallbackModels && servedModel
    ? singleLine(servedModel)
    : target.modelValue;
}

function logResponseUsage(
  request: AiTextRequest,
  target: OpenAiCompatibleTarget,
  usage: ChatResponse["usage"],
  latencyStartMs: number,
  servedModel?: string,
): { completionTokens: number; reasoningTokens: number } {
  const promptTokens = usage?.prompt_tokens ?? 0;
  const completionTokens = usage?.completion_tokens ?? 0;
  const reasoningTokens = usage?.completion_tokens_details?.reasoning_tokens ?? 0;
  if (request.route) {
    logTokenUsage({
      route: request.route,
      model: getConfiguredModel(),
      deployment: servedDeployment(target, servedModel),
      promptTokens,
      completionTokens,
      reasoningTokens,
      cachedTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
      totalTokens: usage?.total_tokens ?? (promptTokens + completionTokens),
      latencyMs: Date.now() - latencyStartMs,
      timestamp: Date.now(),
      compacted: request.compactionMeta?.compacted ?? false,
      compactedMessageCount: request.compactionMeta?.compactedMessageCount ?? 0,
    });
  }
  return { completionTokens, reasoningTokens };
}

/**
 * One non-streamed request that must answer with a call to
 * `request.toolChoice.name`. Returns that call, or null when the model did
 * not make it: the caller decides what an absent call means, and nothing is
 * retried here.
 */
export async function callOpenAiCompatibleToolCall(
  initialTarget: OpenAiCompatibleTarget,
  request: AiTextRequest & { toolChoice: { name: string } },
): Promise<AiToolCallEvent | null> {
  const { response, target, latencyStartMs } =
    await requestOpenAiCompatibleResponse(initialTarget, request);
  const payload = (await response.json()) as ChatResponse;
  logResponseUsage(request, target, payload.usage, latencyStartMs, payload.model);

  const name = request.toolChoice.name;
  const call = payload.choices?.[0]?.message?.tool_calls?.find(
    (candidate) => candidate?.function?.name === name,
  );
  if (typeof call?.function?.arguments !== "string") return null;
  return new AiToolCallEvent(name, call.function.arguments);
}

export async function callOpenAiCompatible(
  initialTarget: OpenAiCompatibleTarget,
  request: AiTextRequest,
): Promise<string> {
  const { response, target, latencyStartMs } =
    await requestOpenAiCompatibleResponse(initialTarget, request);
  const payload = (await response.json()) as ChatResponse;
  const { completionTokens, reasoningTokens } =
    logResponseUsage(request, target, payload.usage, latencyStartMs, payload.model);

  const firstChoice = payload.choices?.[0];
  const messageContent = firstChoice?.message?.content;
  const text = extractOpenAiCompatibleTextContent(messageContent).trim();

  const refusal = firstChoice?.message?.refusal?.trim() ?? "";
  if (!text && refusal) {
    return refusal;
  }

  if (!text) {
    const finishedByLength = firstChoice?.finish_reason === "length";

    if (finishedByLength && completionTokens > 0 && reasoningTokens > 0) {
      const msg = `${target.providerLabel} consumed completion tokens for reasoning without output text`;
      if (request.route) logTokenError(request.route, msg);
      throw new AiReasoningExhaustedError(target.providerLabel);
    }

    const msg = `${target.providerLabel} response did not include text content`;
    if (request.route) logTokenError(request.route, msg);
    throw new Error(msg);
  }
  return text;
}

export async function* streamOpenAiCompatible(
  initialTarget: OpenAiCompatibleTarget,
  request: AiTextRequest,
): AsyncGenerator<string | AiToolCallEvent | AiStreamCutOffEvent, void, void> {
  const { response, target, latencyStartMs, sentReasoningEffort } =
    await requestOpenAiCompatibleResponse(initialTarget, request, true);
  let finishReason: string | null | undefined;
  let usage: ChatResponse["usage"];
  let servedModel: string | undefined;
  let sawText = false;
  let sawVisibleText = false;
  let refusal = "";
  let midStreamError: ChatStreamChunk["error"] | undefined;
  const toolCalls = createToolCallAccumulator();

  for await (const chunk of parseOpenAiCompatibleStream(response, target.providerLabel, request.signal)) {
    servedModel = chunk.model ?? servedModel;
    if (chunk.usage) {
      usage = chunk.usage;
    }
    if (chunk.error) {
      midStreamError = chunk.error;
    }

    const firstChoice = chunk.choices?.[0];
    if (!firstChoice) continue;

    finishReason = firstChoice.finish_reason ?? finishReason;
    toolCalls.add(firstChoice.delta?.tool_calls);
    const textChunk = extractOpenAiCompatibleTextContent(firstChoice.delta?.content);
    if (textChunk) {
      sawText = true;
      if (textChunk.trim()) sawVisibleText = true;
      yield textChunk;
    }

    if (typeof firstChoice.delta?.refusal === "string") {
      refusal += firstChoice.delta.refusal;
    }
  }

  const latencyMs = Date.now() - latencyStartMs;
  const promptTokens = usage?.prompt_tokens ?? 0;
  const completionTokens = usage?.completion_tokens ?? 0;
  const reasoningTokens = usage?.completion_tokens_details?.reasoning_tokens ?? 0;
  const cachedTokens = usage?.prompt_tokens_details?.cached_tokens ?? 0;
  const totalTokens = usage?.total_tokens ?? (promptTokens + completionTokens);

  if (request.route) {
    logTokenUsage({
      route: request.route,
      model: getConfiguredModel(),
      deployment: servedDeployment(target, servedModel),
      promptTokens,
      completionTokens,
      reasoningTokens,
      cachedTokens,
      totalTokens,
      latencyMs,
      timestamp: Date.now(),
      compacted: request.compactionMeta?.compacted ?? false,
      compactedMessageCount: request.compactionMeta?.compactedMessageCount ?? 0,
    });
  }

  // An in-band error arrives after HTTP 200, so there is no status code left to
  // classify. If nothing was streamed the caller has nothing to show and must
  // see the real error; if text was already streamed, the player keeps the
  // partial answer and the truncation is only worth a log.
  if (midStreamError || finishReason === "error") {
    const detail = midStreamError?.message ?? "upstream reported finish_reason=error";
    // What a log may carry: the in-band code and message, never `metadata`.
    const logDetail = midStreamError
      ? summarizeProviderError(midStreamError)
      : singleLine(detail);
    // The whole envelope, not just `message`: OpenRouter can report a generic
    // "Provider returned error" and carry the upstream text in `metadata.raw`.
    const envelope = JSON.stringify({ error: midStreamError ?? { message: detail } });
    const classified = target.classifyFailure?.(
      typeof midStreamError?.code === "number" ? midStreamError.code : 0,
      envelope,
    );
    if (!sawText) {
      // A rejected effort can also arrive in-band, after HTTP 200. With nothing
      // streamed yet it gets the same one-shot removal as the HTTP 400 path in
      // executeOpenAiCompatibleRequest; the retry target sends no effort, so
      // it cannot loop.
      if (!classified && sentReasoningEffort && isReasoningEffortRejection(target, envelope)) {
        rememberReasoningEffortRejection(target, envelope);
        console.warn(
          `[ai-runtime] ${target.providerLabel} rejected the reasoning effort mid-stream on route=${request.route ?? "none"}; retrying once without it`,
        );
        yield* streamOpenAiCompatible({ ...target, supportsReasoningEffort: false }, request);
        return;
      }
      if (request.route) logTokenError(request.route, logDetail);
      throw classified ?? new Error(`${target.providerLabel} stream failed: ${detail}`);
    }
    // A spent quota is the one mid-stream failure the caller can act on, so it
    // is thrown even though text was yielded: the chat route's catch is what
    // ends the game with a closing message, and swallowing the error here
    // ends a capped stream with a bare `[DONE]` that is indistinguishable from
    // a complete answer. Nothing is lost by throwing: the player keeps the text
    // already streamed.
    // Non-quota truncation keeps the original quiet return; Azure classifies
    // only DeploymentNotFound, so its behaviour here is unchanged.
    if (classified instanceof AiQuotaExhaustedError) {
      if (request.route) logTokenError(request.route, logDetail);
      throw classified;
    }
    console.warn(
      `[ai-runtime] ${target.providerLabel} stream ended early on route=${request.route ?? "none"}: ${logDetail}`,
    );
    yield new AiStreamCutOffEvent();
    return;
  }

  // A call to a tool the request did not offer is dropped, so nothing below
  // can replay it as history the provider would reject.
  const calls = toolCalls.complete(new Set((request.tools ?? []).map((tool) => tool.name)));

  // Whether a model writes its reply and calls a tool in the same response is
  // up to the model. One that answered with the call alone gets the call's
  // acknowledgement back and is asked again, with tools switched off, for the
  // text the player is waiting on. It costs one more request, on those turns
  // only, and that request is charged like any other resend (see
  // runOpenAiCompatibleRequest).
  if (calls.length > 0 && !sawVisibleText && request.toolChoice !== "none") {
    yield* calls;
    const [call] = calls;
    console.warn(
      `[ai-runtime] ${target.providerLabel} answered route=${request.route ?? "none"} with a tool call and no text; asking once more for the text`,
    );
    yield* streamOpenAiCompatible(target, {
      ...request,
      toolChoice: "none",
      messages: [
        ...request.messages,
        { role: "assistant", content: "", toolCall: { name: call.name, arguments: call.args } },
      ],
    });
    return;
  }

  yield* calls;
  if (sawText) {
    if (finishReason === "length") yield new AiStreamCutOffEvent();
    return;
  }

  const refusalText = refusal.trim();
  if (refusalText) {
    yield refusalText;
    return;
  }

  if (finishReason === "length" && (!usage || (completionTokens > 0 && reasoningTokens > 0))) {
    const msg = `${target.providerLabel} consumed completion tokens for reasoning without output text`;
    if (request.route) logTokenError(request.route, msg);
    throw new AiReasoningExhaustedError(target.providerLabel);
  }

  const msg = `${target.providerLabel} response did not include text content`;
  if (request.route) logTokenError(request.route, msg);
  throw new Error(msg);
}
