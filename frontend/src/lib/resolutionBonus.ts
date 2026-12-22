import type { ScoringEvent } from "@shared/types/scoring";
import type { TerminalEntry } from "@shared/types/terminal";
import { chargedCommands, isKnownRead } from "@/lib/commandCount";

/**
 * The efficiency bonus for resolving the incident with few commands: the
 * mentor scores single turns, so nothing else rewards a short path. The
 * terminal must back the resolution with a command that ran, succeeded and is
 * not a known read. It counts commands the way the efficiency penalty does.
 */
export function resolutionEfficiencyBonus(entries: readonly TerminalEntry[]): ScoringEvent | null {
  const fixed = entries.some(
    (entry) => entry.mode !== "refused" && entry.exitCode === 0 && !isKnownRead(entry.command, entry.type),
  );
  if (!fixed) return null;
  const count = chargedCommands(entries);
  if (count > 10) return null;
  return {
    type: "bonus",
    dimension: "efficiency",
    points: count <= 5 ? 10 : 5,
    reason: `Resolved with ${count} command${count === 1 ? "" : "s"}`,
    timestamp: Date.now(),
  };
}
