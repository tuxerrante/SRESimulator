import { PHASE_ORDER } from "../../../shared/types/chat";
import {
  TURN_FEEDBACK_TOOL_NAME,
  TURN_SCORE_DIMENSIONS,
  TURN_SCORE_MAX_ENTRIES,
  TURN_SCORE_MAX_POINTS,
  sanitizeTurnFeedback,
} from "../../../shared/types/turn-feedback";
import type { AiTextMessage, AiToolDefinition } from "./ai-runtime";

/**
 * The tool the Dungeon Master calls once per reply with the reply's phase
 * and scores, so they come back next to the text instead of inside it.
 *
 * Descriptions stay short on purpose: the schema is sent with every chat
 * request, and the system prompt's closing section says when to call it.
 * The bounds here are the ones sanitizeTurnFeedback enforces, so a call the
 * schema allows is a call the validator accepts.
 */
export const TURN_FEEDBACK_TOOL: AiToolDefinition = {
  name: TURN_FEEDBACK_TOOL_NAME,
  description: "This reply's phase and scores.",
  parameters: {
    type: "object",
    properties: {
      phase: { enum: PHASE_ORDER },
      scores: {
        type: "array",
        maxItems: TURN_SCORE_MAX_ENTRIES,
        items: {
          type: "object",
          properties: {
            dimension: { enum: TURN_SCORE_DIMENSIONS },
            points: {
              type: "integer",
              minimum: -TURN_SCORE_MAX_POINTS,
              maximum: TURN_SCORE_MAX_POINTS,
            },
            reason: { type: "string" },
          },
          required: ["dimension", "points", "reason"],
        },
      },
      resolved: { type: "boolean" },
    },
    required: ["phase", "scores"],
  },
  ack: "Recorded.",
};

/**
 * One chat history entry as the model will see it. In tool mode an assistant
 * turn whose feedback the client kept is replayed as a `turn_feedback` call,
 * so every earlier reply shows the model calling the tool; a reply that never
 * called it stays plain text. Feedback that fails validation is dropped, not
 * repaired: the client is not trusted to write the model's history.
 */
export function toModelHistoryMessage(
  message: { role: "user" | "assistant"; content: string; feedback?: unknown },
  withToolCalls: boolean,
): AiTextMessage {
  const base: AiTextMessage = { role: message.role, content: message.content };
  if (!withToolCalls || message.role !== "assistant" || message.feedback === undefined) {
    return base;
  }
  const feedback = sanitizeTurnFeedback(message.feedback);
  if (!feedback) return base;
  return {
    ...base,
    toolCall: { name: TURN_FEEDBACK_TOOL_NAME, arguments: JSON.stringify(feedback) },
  };
}
