import type { ChatMessage } from "@shared/types/chat";
import type { TerminalEntry, TerminalWatch } from "@shared/types/terminal";
import { actsOnCluster, FAILED_OUTPUT } from "@shared/clusterActions";
import { extractOutsideChanges } from "@shared/types/turn-feedback";
import {
  commandMutatesState,
  MAX_MUTATION_COMMAND_CHARS,
  MAX_REPORTED_MUTATIONS,
} from "@shared/clusterStateMutation";
import { MAX_HISTORY_ENTRIES, MAX_WATCH_ROWS, truncateOutput } from "@shared/terminalHistory";

/**
 * Whether the command of an entry may have taken effect. A rendered answer that failed
 * (NotFound) and a refused request changed nothing; for a model answer, or none,
 * an error does not prove that, so the command counts and the backend hands the
 * session to the model.
 */
function tookEffect({ mode, exitCode }: TerminalEntry): boolean {
  return mode !== "refused" && (exitCode === 0 || mode !== "scenario-state");
}

function changedState(entry: TerminalEntry): boolean {
  return commandMutatesState(entry.command) && tookEffect(entry);
}

/** Of the entries sent, how many may be changes older than the rest. */
const MAX_KEPT_CHANGES = 6;

/**
 * The last entries, in which the newest changes stay whatever came after them:
 * without the fix in the list, the mentor asks for it again and the Terminal
 * goes back to the broken state.
 */
function sentEntries(entries: readonly TerminalEntry[]): TerminalEntry[] {
  const changes = entries
    .filter((entry) => entry.exitCode === 0 && tookEffect(entry) && actsOnCluster(entry.command) && !FAILED_OUTPUT.test(entry.output))
    .slice(-MAX_KEPT_CHANGES);
  const others = entries.filter((entry) => !changes.includes(entry)).slice(changes.length - MAX_HISTORY_ENTRIES);
  return entries.filter((entry) => changes.includes(entry) || others.includes(entry));
}

/** When something last changed, in the Terminal (Azure, Helm and node shells included) or outside it; 0 for never. */
export function lastChangeAt(entries: readonly TerminalEntry[], messages: readonly ChatMessage[]): number {
  return Math.max(
    0,
    ...entries.filter((entry) => actsOnCluster(entry.command) && tookEffect(entry)).map(({ timestamp }) => timestamp),
    ...outsideChanges(messages).map(({ at }) => at),
  );
}

/** The changes the mentor said someone made outside the Terminal, oldest first, each with the time of its reply. */
export function outsideChanges(messages: readonly ChatMessage[]): { text: string; at: number }[] {
  return messages
    .filter(({ role, failed }) => role === "assistant" && !failed)
    .flatMap(({ content, timestamp }) => extractOutsideChanges(content).map((text) => ({ text, at: timestamp })));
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
 * last entries and changes with their output cut to `maxOutputChars`, and every state-changing command of
 * the session, which the backend replays to know the cluster's state. A change
 * made outside the Terminal is one it cannot replay, so it has no command.
 * `clientTime`, the client's clock, aligns them: build this right before sending.
 */
export function buildTerminalContext(
  entries: readonly TerminalEntry[],
  messages: readonly ChatMessage[],
  maxOutputChars?: number,
) {
  const clientTime = Date.now();
  const commandHistory = sentEntries(entries).map((e) => {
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
  const mutations = [
    ...entries.filter(changedState).map((e) => ({
      command: e.command.slice(0, MAX_MUTATION_COMMAND_CHARS + 1),
      at: e.timestamp,
      rendered: e.mode === "scenario-state",
    })),
    ...outsideChanges(messages).map(({ at }) => ({ command: "", at, rendered: false })),
  ].sort((a, b) => a.at - b.at);
  return {
    commandHistory,
    // The history above is a window; these cover the whole session.
    stateMutated: mutations.length > 0,
    mutations: mutations.length <= MAX_REPORTED_MUTATIONS ? mutations : undefined,
    clientTime,
  };
}
