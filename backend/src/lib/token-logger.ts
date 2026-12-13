import { singleLine } from "./log-line";

export type AiRoute = "chat" | "command" | "scenario" | "probe";

export interface TokenUsageEntry {
  route: AiRoute;
  model: string;
  deployment?: string;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  totalTokens: number;
  latencyMs: number;
  timestamp: number;
  compacted: boolean;
  compactedMessageCount: number;
}

const recentEntries: TokenUsageEntry[] = [];
const MAX_ENTRIES = 200;

interface RouteTotals {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  errors: number;
}

function emptyTotals(): RouteTotals {
  return { requests: 0, promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, errors: 0 };
}

const routeTotals: Record<AiRoute, RouteTotals> = {
  chat: emptyTotals(),
  command: emptyTotals(),
  scenario: emptyTotals(),
  probe: emptyTotals(),
};

export function logTokenUsage(entry: TokenUsageEntry): void {
  recentEntries.push(entry);
  if (recentEntries.length > MAX_ENTRIES) {
    recentEntries.splice(0, recentEntries.length - MAX_ENTRIES);
  }

  const totals = routeTotals[entry.route];
  totals.requests += 1;
  totals.promptTokens += entry.promptTokens;
  totals.completionTokens += entry.completionTokens;
  totals.reasoningTokens += entry.reasoningTokens;
  totals.cachedTokens += entry.cachedTokens;

  const deploymentTag = entry.deployment ? ` deployment=${entry.deployment}` : "";
  const cachedTag = entry.cachedTokens > 0 ? ` cached=${entry.cachedTokens}` : "";
  console.log(
    `[token-usage] route=${entry.route} model=${entry.model}${deploymentTag} ` +
    `prompt=${entry.promptTokens} completion=${entry.completionTokens} ` +
    `reasoning=${entry.reasoningTokens}${cachedTag} total=${entry.totalTokens} ` +
    `latency=${entry.latencyMs}ms` +
    (entry.compacted ? ` compacted=${entry.compactedMessageCount}msgs` : "")
  );
}

function sanitizeLogString(s: string): string {
  return s.replace(/[\r\n"\\]/g, " ").slice(0, 200);
}

const MAX_PROVIDER_MESSAGE_CHARS = 120;

/**
 * What a failed provider response may put in a log: the HTTP status and, when
 * the body is OpenAI-style JSON, the provider's own error code and message.
 * Never the rest of the body. OpenRouter's moderation refusal carries the
 * flagged player text in `error.metadata.flagged_input`, and `metadata.raw`
 * can hold the upstream provider's response; a body that is not JSON is
 * reported by size alone.
 */
export function summarizeProviderFailure(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown; message?: unknown } };
    return summarizeProviderError(parsed?.error, `HTTP ${status}`);
  } catch {
    return `HTTP ${status} (non-JSON body, ${body.length} chars)`;
  }
}

/** The same for an in-band error object from a stream, which has no status. */
export function summarizeProviderError(
  error: { code?: unknown; message?: unknown } | undefined,
  prefix = "in-band error",
): string {
  const code =
    typeof error?.code === "string" || typeof error?.code === "number" ? ` code=${error.code}` : "";
  const message =
    typeof error?.message === "string" && error.message.trim()
      ? ` ${singleLine(error.message, MAX_PROVIDER_MESSAGE_CHARS)}`
      : "";
  return `${prefix}${code}${message}`;
}

export function logTokenError(route: AiRoute, error: string): void {
  routeTotals[route].errors += 1;
  console.error(`[token-usage] route=${route} error="${sanitizeLogString(error)}"`);
}

export function getTokenMetrics(): {
  perRoute: typeof routeTotals;
  recentEntries: TokenUsageEntry[];
} {
  return {
    perRoute: Object.fromEntries(
      Object.entries(routeTotals).map(([route, totals]) => [route, { ...totals }]),
    ) as typeof routeTotals,
    recentEntries: recentEntries.map((entry) => ({ ...entry })),
  };
}

// ts-unused-exports:disable-next-line
export function _resetForTests(): void {
  recentEntries.length = 0;
  for (const route of Object.keys(routeTotals) as AiRoute[]) {
    Object.assign(routeTotals[route], emptyTotals());
  }
}
