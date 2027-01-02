import type { TerminalAccuracy } from "../../../shared/types/terminal-accuracy";
import { getAiReadiness } from "./ai-config";
import { getOpenRouterModelForRoute } from "./ai-providers/openrouter";

/**
 * Measured on 2 January 2027: 98 commands of simulated games with the prompt of
 * v0.11.9, the 20 s limit and the reasoning effort of production, every output
 * rated blind by three groups of AI raters. An answer that came too late counts
 * as wrong. Measure a model on the current prompt before adding it: without an
 * entry the tutorial gives no number.
 */
const MEASURED: Readonly<Record<string, TerminalAccuracy>> = {
  "mistralai/mistral-5-flash": { wrongPercent: 33, misleadingPercent: 5 },
};

export function getTerminalAccuracy(): TerminalAccuracy | null {
  const { ready, mockMode, provider } = getAiReadiness();
  if (!ready || mockMode || provider !== "openrouter") return null;
  return MEASURED[getOpenRouterModelForRoute("command")] ?? null;
}
