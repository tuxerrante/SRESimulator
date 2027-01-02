import type { TerminalAccuracy } from "../../../shared/types/terminal-accuracy";
import { getAiReadiness } from "./ai-config";
import { getOpenRouterModelForRoute } from "./ai-providers/openrouter";

/**
 * Measured on 2 January 2027: 120 recorded commands per model, the 20 s limit of
 * production, answers rated blind by an AI model. An answer that came too late
 * counts as wrong. Mistral 5 ran on effort "low", Mistral Small 4 on "none".
 * Measure a new Terminal model before adding it: a model that is not here gets
 * the tutorial's note without numbers.
 */
const MEASURED: Readonly<Record<string, TerminalAccuracy>> = {
  "mistralai/mistral-5-flash": { wrongPercent: 30, misleadingPercent: 3 },
  "mistralai/mistral-5-nano": { wrongPercent: 46, misleadingPercent: 8 },
  "mistralai/mistral-small-2603": { wrongPercent: 82, misleadingPercent: 32 },
};

export function getTerminalAccuracy(): TerminalAccuracy | null {
  const { ready, mockMode, provider } = getAiReadiness();
  if (!ready || mockMode || provider !== "openrouter") return null;
  return MEASURED[getOpenRouterModelForRoute("command")] ?? null;
}
