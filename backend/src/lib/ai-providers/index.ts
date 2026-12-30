import type { AiProvider } from "../ai-config";
import { buildAzureOpenAiTarget } from "./azure-openai";
import { buildOpenRouterTarget } from "./openrouter";
import {
  callOpenAiCompatible,
  callOpenAiCompatibleToolCall,
  streamOpenAiCompatible,
} from "./openai-compatible";
import { generateVertexText, streamVertexText } from "./vertex";
import type { AiStreamCutOffEvent, AiTextRequest, AiToolCallEvent, OpenAiCompatibleTarget } from "./types";

export interface AiProviderAdapter {
  generate(request: AiTextRequest): Promise<string>;
  stream(request: AiTextRequest): AsyncGenerator<string | AiToolCallEvent | AiStreamCutOffEvent, void, void>;
  /**
   * Whether `stream` sends `request.tools` and yields the model's calls as
   * AiToolCallEvents. An adapter without it ignores the tools, so a caller
   * that needs the result asks for it some other way (the chat route falls
   * back to inline reply markers).
   */
  supportsTools?: boolean;
  /** A non-streamed request forced to call `request.toolChoice.name`. */
  generateToolCall?(
    request: AiTextRequest & { toolChoice: { name: string } },
  ): Promise<AiToolCallEvent | null>;
  /**
   * Whether a keep-alive request spends a quota shared by every player rather
   * than just warming a per-deployment cold path. `warmupAiModel` skips those
   * providers: on OpenRouter's free tier the budget is account-wide and daily,
   * so a warmup fired on a catalog-served scenario costs a request that no
   * player ever sees, and it bypasses the Express-level budget middleware
   * that would otherwise account for it.
   */
  warmupCostsSharedQuota?: boolean;
}

/**
 * The target is rebuilt per request because the model/deployment is
 * route-scoped, and because every input it reads is an env var that a test or
 * an operator can change between calls.
 */
function openAiCompatibleAdapter(
  buildTarget: (request: AiTextRequest) => OpenAiCompatibleTarget,
): AiProviderAdapter {
  return {
    generate: (request) => callOpenAiCompatible(buildTarget(request), request),
    stream: (request) => streamOpenAiCompatible(buildTarget(request), request),
    generateToolCall: (request) => callOpenAiCompatibleToolCall(buildTarget(request), request),
    supportsTools: true,
  };
}

const PROVIDER_ADAPTERS: Record<AiProvider, AiProviderAdapter> = {
  vertex: { generate: generateVertexText, stream: streamVertexText },
  "azure-openai": openAiCompatibleAdapter(buildAzureOpenAiTarget),
  openrouter: {
    ...openAiCompatibleAdapter(buildOpenRouterTarget),
    warmupCostsSharedQuota: true,
  },
};

export function getProviderAdapter(provider: AiProvider): AiProviderAdapter {
  return PROVIDER_ADAPTERS[provider];
}
