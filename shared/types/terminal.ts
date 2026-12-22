import type { CompatibleCommandType } from "./platform";

export interface TerminalEntry {
  id: string;
  command: string;
  output: string;
  timestamp: number;
  exitCode: number;
  type: CompatibleCommandType;
  /**
   * How the backend answered: `scenario-state` when it rendered the output
   * itself, `refused` when it rejected the request before running the command,
   * `replay` when the client repeated the model's earlier answer to the same read.
   */
  mode?: string;
}
