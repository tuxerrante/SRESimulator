import { commandMutatesState } from "@shared/clusterStateMutation";
import type { ScoringEvent } from "@shared/types/scoring";
import type { TerminalEntry } from "@shared/types/terminal";

/**
 * The efficiency bonus for resolving the incident with few distinct commands:
 * the mentor scores single turns, so nothing else rewards a short path.
 * The terminal must back the resolution with a state-changing command that ran
 * and succeeded. Refused commands never ran, so they do not count, and
 * repeating a command does not count twice.
 */
export function resolutionEfficiencyBonus(entries: readonly TerminalEntry[]): ScoringEvent | null {
  const ran = entries.filter((entry) => entry.mode !== "refused");
  if (!ran.some((entry) => entry.exitCode === 0 && commandMutatesState(entry.command))) return null;
  const distinct = new Set(ran.map((entry) => `${entry.type} ${entry.command.trim()}`)).size;
  if (distinct > 10) return null;
  const points = distinct <= 5 ? 10 : 5;
  return {
    type: "bonus",
    dimension: "efficiency",
    points,
    reason: `Resolved with ${distinct} distinct command${distinct === 1 ? "" : "s"}`,
    timestamp: Date.now(),
  };
}
