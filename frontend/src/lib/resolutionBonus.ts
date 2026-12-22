import type { ScoringEvent } from "@shared/types/scoring";
import type { TerminalEntry } from "@shared/types/terminal";

/**
 * The efficiency bonus for resolving the incident with few distinct commands:
 * the mentor scores single turns, so nothing else rewards a short path.
 * Repeating a command does not count, and resolving without one earns nothing.
 */
export function resolutionEfficiencyBonus(entries: readonly TerminalEntry[]): ScoringEvent | null {
  const distinct = new Set(entries.map((entry) => `${entry.type} ${entry.command.trim()}`)).size;
  const points = distinct === 0 ? 0 : distinct <= 5 ? 10 : distinct <= 10 ? 5 : 0;
  if (points === 0) return null;
  return {
    type: "bonus",
    dimension: "efficiency",
    points,
    reason: `Resolved with ${distinct} distinct command${distinct === 1 ? "" : "s"}`,
    timestamp: Date.now(),
  };
}
