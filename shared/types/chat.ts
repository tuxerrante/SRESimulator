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
  /**
   * Set by the client on both messages of a turn that ended in an error.
   * They stay on screen but are not sent back as history, so a rejected
   * turn cannot fail every turn after it.
   */
  failed?: boolean;
}

/**
 * The most characters one chat message from the player may carry. The chat
 * input will not send a longer one and the backend answers it with a 400.
 */
export const MAX_CHAT_MESSAGE_CHARS = 4000;

/** The chat route's JSON body limit; a larger request is answered 413. */
export const MAX_CHAT_REQUEST_BYTES = 256 * 1024;

/** What the player reads when a chat message is refused for its length. */
export const CHAT_MESSAGE_TOO_LONG_ERROR =
  `Chat messages are limited to ${MAX_CHAT_MESSAGE_CHARS.toLocaleString("en-US")} characters. ` +
  "Shorten yours and send it again.";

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
