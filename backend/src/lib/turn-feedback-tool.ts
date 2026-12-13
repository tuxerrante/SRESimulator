import { PHASE_ORDER } from "../../../shared/types/chat";
import {
  TURN_FEEDBACK_TOOL_NAME,
  TURN_SCORE_DIMENSIONS,
  TURN_SCORE_MAX_ENTRIES,
  TURN_SCORE_MAX_POINTS,
  extractInlinePhase,
  extractInlineScores,
  sanitizeTurnFeedback,
  type TurnFeedback,
} from "../../../shared/types/turn-feedback";
import type { AiTextMessage, AiToolDefinition, TurnFeedbackMode } from "./ai-runtime";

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
 * The inline marker lines for kept feedback that the reply text lacks: the
 * score a repair call gave a reply that carried none, so the history shows
 * the model's own markers on every scored reply.
 */
function missingMarkerLines(content: string, feedback: TurnFeedback): string {
  const lines: string[] = [];
  if (feedback.phase && !extractInlinePhase(content)) lines.push(`[PHASE:${feedback.phase}]`);
  if (extractInlineScores(content).length === 0) {
    for (const score of feedback.scores) {
      const reason = score.reason.replace(/[[\]]/g, "");
      lines.push(`[SCORE:${score.dimension}:${score.points > 0 ? "+" : ""}${score.points}:${reason}]`);
    }
  }
  return lines.length > 0 ? `\n${lines.join("\n")}` : "";
}

/**
 * One chat history entry as the model will see it, with the feedback the
 * client kept for an assistant reply rendered in the mode's own format: in
 * `tool` mode a `turn_feedback` call, so every earlier reply shows the model
 * calling the tool; otherwise the marker lines the reply text is missing.
 * Feedback that fails validation is dropped, not repaired: the client is not
 * trusted to write the model's history.
 */
export function toModelHistoryMessage(
  message: { role: "user" | "assistant"; content: string; feedback?: unknown },
  mode: TurnFeedbackMode,
): AiTextMessage {
  const base: AiTextMessage = { role: message.role, content: message.content };
  if (message.role !== "assistant" || message.feedback === undefined) return base;
  const feedback = sanitizeTurnFeedback(message.feedback);
  if (!feedback) return base;
  if (mode !== "tool") {
    return { ...base, content: message.content + missingMarkerLines(message.content, feedback) };
  }
  return {
    ...base,
    toolCall: { name: TURN_FEEDBACK_TOOL_NAME, arguments: JSON.stringify(feedback) },
  };
}
