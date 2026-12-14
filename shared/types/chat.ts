import type { CompatibleCommandType } from "./platform";
import type { TurnFeedback } from "./turn-feedback";

export type MessageRole = "user" | "assistant";

export interface ChatMessage {
  id: string;
  role: MessageRole;
  content: string;
  timestamp: number;
  phase?: InvestigationPhase;
  commands?: ExtractedCommand[];
  /**
   * The `turn_feedback` call the model made with this reply, kept so the
   * reply goes back as history with its call (the backend re-validates it).
   */
  feedback?: TurnFeedback;
}

export interface ExtractedCommand {
  type: CompatibleCommandType;
  command: string;
  executed: boolean;
}

export type InvestigationPhase =
  | "reading"
  | "context"
  | "facts"
  | "theory"
  | "action";

export const PHASE_LABELS: Record<InvestigationPhase, string> = {
  reading: "Reading",
  context: "Context Gathering",
  facts: "Facts Gathering",
  theory: "Theory Building",
  action: "Action",
};

export const PHASE_ORDER: InvestigationPhase[] = [
  "reading",
  "context",
  "facts",
  "theory",
  "action",
];
