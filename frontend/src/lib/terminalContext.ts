import type { TerminalEntry, TerminalWatch } from "@shared/types/terminal";
import {
  commandMutatesState,
  MAX_MUTATION_COMMAND_CHARS,
  MAX_REPORTED_MUTATIONS,
} from "@shared/clusterStateMutation";
import { MAX_HISTORY_ENTRIES, MAX_WATCH_ROWS, truncateOutput } from "@shared/terminalHistory";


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

/** When the watch stops printing: stopped by the player or the next command, or at its end. */
export function watchEnd(entry: TerminalEntry, watch: TerminalWatch): number {
  return watch.stoppedAt ?? entry.timestamp + watch.durationMs;
}

/** The rows a `get -w` entry had printed by `now`, newest last. */
export function printedWatchRows(entry: TerminalEntry, now: number): string[] {
  const { watch } = entry;
  if (!watch) return [];
  const shownUntil = Math.min(now, watchEnd(entry, watch));
  return watch.events
    .filter((event) => entry.timestamp + event.afterMs <= shownUntil)
    .map((event) => event.line);
}

/**
 * What the terminal tells the backend with a command or a chat message: the
 * last entries with their output cut to `maxOutputChars`, and every state-changing command of
 * the session, which the backend replays to know the cluster's state.
 * `clientTime`, the client's clock, aligns them: build this right before sending.
 */
export function buildTerminalContext(entries: readonly TerminalEntry[], maxOutputChars?: number) {
  const clientTime = Date.now();
  const commandHistory = entries.slice(-MAX_HISTORY_ENTRIES).map((e) => {
    const watchRows = printedWatchRows(e, clientTime).slice(-MAX_WATCH_ROWS);
    return {
      command: e.command,
      output: truncateOutput(e.output, maxOutputChars),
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
    clientTime,
  };
}
