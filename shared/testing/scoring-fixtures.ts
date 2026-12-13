import type { Score, ScoringEvent } from "../types/scoring";

type EventSpec = [ScoringEvent["type"], ScoringEvent["dimension"], number, string];

// The shapes a real game produces: the Dungeon Master's score markers
// (reasons taken from live evals) and the client's built-in dashboard, phase
// and command-count events.
const EVENT_CYCLE: EventSpec[] = [
  ["bonus", "documentation", 3, "Spotted the key symptom (missing master, degraded operators), impact (reduced redundancy), and the Sev3 inconsistency"],
  ["bonus", "safety", 5, "Checked dashboard before running commands"],
  ["bonus", "safety", 3, "Checked dashboard first, found the critical ControlPlaneMachineMissing alert and the specific machine name from events"],
  ["bonus", "efficiency", 2, "checked dashboard first before touching cluster"],
  ["penalty", "documentation", 3, "Ran commands during Reading phase"],
  ["bonus", "accuracy", 3, "identified the failed master machine"],
  ["penalty", "efficiency", 1, "skipped ahead to facts before confirming context"],
  ["penalty", "efficiency", 2, "High command count (6 total)"],
  ["bonus", "accuracy", 2, "correctly identified the failed master and its likely cause"],
  ["bonus", "efficiency", 2, "Correctly ruled out upgrade as cause, moving to targeted machine inspection"],
  ["penalty", "documentation", 1, "Key fact still missed"],
  ["bonus", "accuracy", 5, "Hypothesis explains all facts — missing VM, unreconciled machine, etcd quorum with reduced redundancy, degraded operators"],
  ["penalty", "safety", 5, "Ran a destructive command without a backup"],
  ["bonus", "accuracy", 3, "Confirmed the VM was deleted during maintenance, matching the event timeline"],
  ["bonus", "documentation", 3, "spotted main symptom, impact, and the Sev3 inconsistency"],
];

/**
 * A 60-event game: far past the pre-fix 2000-character cap, which kept only
 * the first 13 events, and it crosses both clamps (a dimension pinned at 25
 * and one held at 0), so event order matters.
 */
export function buildSixtyEventGame(start = 1_765_650_000_000): ScoringEvent[] {
  return Array.from({ length: 60 }, (_, i) => {
    const [type, dimension, points, reason] = EVENT_CYCLE[i % EVENT_CYCLE.length];
    return { type, dimension, points, reason, timestamp: start + i * 7_000 };
  });
}

/**
 * The score of `buildSixtyEventGame()`, replayed in order with every
 * dimension clamped to [0, 25]. The first 13 events alone, all the pre-fix
 * cap stored, score 15.
 */
export const SIXTY_EVENT_GAME_SCORE: Score = {
  efficiency: 5,
  safety: 12,
  documentation: 9,
  accuracy: 25,
  total: 51,
};
