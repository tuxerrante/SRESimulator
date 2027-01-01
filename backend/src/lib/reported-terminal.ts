import type { Scenario } from "../../../shared/types/game";
import { isCommandType } from "../../../shared/commandBlocks";
import { MAX_MUTATION_COMMAND_CHARS, MAX_REPORTED_MUTATIONS } from "../../../shared/clusterStateMutation";
import { MAX_COMMAND_CHARS, MAX_HISTORY_ENTRIES, MAX_WATCH_ROWS, truncateOutput } from "../../../shared/terminalHistory";
import { MAX_OUTSIDE_CHANGE_CHARS, MAX_OUTSIDE_CHANGES } from "../../../shared/types/turn-feedback";
import type { RenderOptions, StateMutation } from "./openshift-state-render";
import { resolveAngleBracketPlaceholders } from "./prompts/scenario-resources";

/** What the client reports about its terminal with a command or a chat message. */
export interface ReportedTerminal {
  /** The client saw this session run a state-changing command. */
  stateMutated?: unknown;
  /** Every state-changing command of the session, with its client timestamp and whether the renderer answered it. */
  mutations?: unknown;
  /** The client clock when it sent this request, to align `mutations` timestamps. */
  clientTime?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The reported mutations on the server clock, or undefined when the client sent none or a bad list. */
function parseReportedMutations(
  mutations: unknown,
  clientTime: unknown,
  nowMs: number,
  resolve: (command: string) => string,
): StateMutation[] | undefined {
  if (!Array.isArray(mutations) || mutations.length > MAX_REPORTED_MUTATIONS) return undefined;
  const skew = typeof clientTime === "number" && Number.isFinite(clientTime) ? nowMs - clientTime : 0;
  const parsed: StateMutation[] = [];
  for (const entry of mutations) {
    if (!isRecord(entry)) return undefined;
    const { command, at, rendered } = entry;
    if (
      typeof rendered !== "boolean" ||
      typeof command !== "string" ||
      typeof at !== "number" ||
      !Number.isFinite(at)
    ) {
      return undefined;
    }
    // Finite inputs can still overflow: a time the server clock cannot hold
    // makes the list as unusable as a malformed entry.
    const serverAt = at + skew;
    if (!Number.isFinite(serverAt)) return undefined;
    // An oversized command is not parsed: it stands as a change the renderer
    // does not model, so the deletions before it still replay.
    const oversized = command.length > MAX_MUTATION_COMMAND_CHARS;
    parsed.push({
      command: oversized ? "" : resolve(command),
      at: Math.max(0, Math.min(nowMs, serverAt)),
      rendered: rendered && !oversized,
    });
  }
  return parsed;
}

/** The options that replay the reported session on the server clock, as the command route renders it. */
export function reportedRenderOptions(
  reported: ReportedTerminal,
  history: readonly unknown[] | undefined,
  scenario: Scenario | null,
  nowMs: number,
): RenderOptions {
  return {
    history,
    stateMutated: reported.stateMutated === true,
    // The client keeps the command as typed, with any <placeholder>.
    mutations: parseReportedMutations(reported.mutations, reported.clientTime, nowMs, (command) =>
      resolveAngleBracketPlaceholders(command, scenario),
    ),
    nowMs,
  };
}

/** The outside changes the client reports, each one bounded line. Anything else is dropped. */
export function parseOutsideChanges(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((change): change is string => typeof change === "string")
    .slice(-MAX_OUTSIDE_CHANGES)
    .map((change) => change.replace(/\s+/g, " ").trim().slice(0, MAX_OUTSIDE_CHANGE_CHARS))
    .filter(Boolean);
}

/** A terminal entry the chat coach is shown. */
export interface TerminalHistoryEntry {
  command: string;
  /** At most MAX_ENTRY_OUTPUT_CHARS, marked when cut. */
  output: string;
  exitCode?: number;
  /** How the backend answered (`scenario-state`, `replay`, `refused`, `mock`); none for the model. */
  mode?: string;
  /** The last rows a `get -w` printed after its table. */
  watchRows?: string[];
}

const MAX_WATCH_ROW_CHARS = 200;
const MAX_MODE_CHARS = 32;

function truncate(text: string, max: number, marker = ""): string {
  return text.length > max ? text.slice(0, max) + marker : text;
}

/**
 * The client's terminal history, bounded and with placeholders resolved. A
 * malformed entry is dropped and anything but an array is no history: the
 * chat answers without the terminal rather than failing the player's message.
 */
export function parseTerminalHistory(raw: unknown, scenario: Scenario | null): TerminalHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: TerminalHistoryEntry[] = [];
  for (const entry of raw.slice(-MAX_HISTORY_ENTRIES)) {
    if (!isRecord(entry)) continue;
    const { command, output, type, exitCode, mode, watchRows } = entry;
    if (typeof command !== "string" || command.trim() === "" || typeof output !== "string") continue;
    if (typeof type !== "string" || !isCommandType(type)) continue;
    const rows = Array.isArray(watchRows)
      ? watchRows
          .filter((row): row is string => typeof row === "string")
          .slice(-MAX_WATCH_ROWS)
          .map((row) => truncate(row, MAX_WATCH_ROW_CHARS))
      : [];
    entries.push({
      command: truncate(
        resolveAngleBracketPlaceholders(command.slice(0, MAX_COMMAND_CHARS), scenario),
        MAX_MUTATION_COMMAND_CHARS,
        "...",
      ),
      output: truncateOutput(output),
      ...(Number.isInteger(exitCode) ? { exitCode: exitCode as number } : {}),
      ...(typeof mode === "string" && mode !== "" ? { mode: truncate(mode, MAX_MODE_CHARS) } : {}),
      ...(rows.length ? { watchRows: rows } : {}),
    });
  }
  return entries;
}
