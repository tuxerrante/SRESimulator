import type { CompatibleCommandType } from "./platform";

/** A `get -w` the backend rendered: the rows it prints after the table, on a schedule. */
export interface TerminalWatch {
  /** Each row prints `afterMs` after the entry's timestamp. */
  events: { afterMs: number; line: string }[];
  /** When the watch ends on its own, after the entry's timestamp. */
  durationMs: number;
  /** When the player stopped it, or the next command did (client time). */
  stoppedAt?: number;
}

export interface TerminalEntry {
  id: string;
  command: string;
  output: string;
  timestamp: number;
  exitCode: number;
  type: CompatibleCommandType;
  /**
   * How the backend answered: `scenario-state` when it rendered the output
   * itself, `refused` when it rejected the request before running the command
   * or the connection was lost before its answer came,
   * `replay` when the client repeated the model's earlier answer to the same read.
   */
  mode?: string;
  watch?: TerminalWatch;
}
