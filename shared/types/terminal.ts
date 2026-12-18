import type { CompatibleCommandType } from "./platform";

export interface TerminalEntry {
  id: string;
  command: string;
  output: string;
  timestamp: number;
  exitCode: number;
  type: CompatibleCommandType;
  /** How the backend answered: `scenario-state` when it rendered the output itself. */
  mode?: string;
}
