import type { TerminalEntry } from "@shared/types/terminal";
import {
  commandMutatesState,
  MAX_MUTATION_COMMAND_CHARS,
  MAX_REPORTED_MUTATIONS,
} from "@shared/clusterStateMutation";

const MAX_COMMAND_HISTORY = 24;
const MAX_ENTRY_OUTPUT_CHARS = 800;
/** The watch rows of an entry sent along with its output, newest kept. */
const MAX_WATCH_ROWS = 5;

/**
 * Whether an entry may have changed cluster state. A rendered answer that failed
 * (NotFound) and a refused request changed nothing; for a model answer, or none,
 * an error does not prove that, so the command counts and the backend hands the
 * session to the model.
 */
export function changedState(entry: TerminalEntry): boolean {
  return (
    commandMutatesState(entry.command) &&
    entry.mode !== "refused" &&
    (entry.exitCode === 0 || entry.mode !== "scenario-state")
  );
}

/** The rows a `get -w` entry had printed by `now`, newest last. */
function printedWatchRows(entry: TerminalEntry, now: number): string[] {
  const { watch } = entry;
  if (!watch) return [];
  const shownUntil = Math.min(now, watch.stoppedAt ?? entry.timestamp + watch.durationMs);
  return watch.events
    .filter((event) => entry.timestamp + event.afterMs <= shownUntil)
    .map((event) => event.line)
    .slice(-MAX_WATCH_ROWS);
}

/**
 * What the terminal tells the backend with a command or a chat message: the
 * last entries with their output cut short, and every state-changing command of
 * the session, which the backend replays to know the cluster's state. The
 * request also carries `clientTime`, its own clock when sent, to align them.
 */
export function buildTerminalContext(entries: readonly TerminalEntry[], now: number) {
  const commandHistory = entries.slice(-MAX_COMMAND_HISTORY).map((e) => {
    const watchRows = printedWatchRows(e, now);
    return {
      command: e.command,
      output: e.output.length > MAX_ENTRY_OUTPUT_CHARS
        ? e.output.slice(0, MAX_ENTRY_OUTPUT_CHARS) + "\n...(truncated)"
        : e.output,
      type: e.type,
      exitCode: e.exitCode,
      ...(e.mode ? { mode: e.mode } : {}),
      ...(watchRows.length ? { watchRows } : {}),
    };
  });
  const mutations = entries
    .filter(changedState)
    .map((e) => ({
      command: e.command.slice(0, MAX_MUTATION_COMMAND_CHARS + 1),
      at: e.timestamp,
      rendered: e.mode === "scenario-state",
    }));
  return {
    commandHistory,
    // The history above is a window; these cover the whole session.
    stateMutated: mutations.length > 0,
    mutations: mutations.length <= MAX_REPORTED_MUTATIONS ? mutations : undefined,
  };
}
