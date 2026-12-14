import type { Scenario } from "../../../shared/types/game";
import {
  extractInlineScores,
  parseTurnFeedbackArguments,
  type TurnFeedback,
} from "../../../shared/types/turn-feedback";
import { reserveOptionalAiRequest } from "./ai-budget";
import { generateAiToolCall, type AiTextMessage } from "./ai-runtime";
import { buildScoreRepairPrompt } from "./prompts/system";
import { TURN_FEEDBACK_TOOL } from "./turn-feedback-tool";

// Room for a short reasoning pass and one call; the answer itself is tiny.
const REPAIR_MAX_TOKENS = 1024;
const REPAIR_NOTE =
  "Call turn_feedback to score what I did in my previous message, the one your last reply answered.";

/** Whether a finished reply needs a repair: it has text and no valid score. */
export function needsScoreRepair(reply: string): boolean {
  return reply.trim() !== "" && extractInlineScores(reply).length === 0;
}

/**
 * Scores a reply the model sent without a `[SCORE:...]` marker, with one
 * small non-streamed request forced to call `turn_feedback` over the same
 * history plus that reply.
 *
 * The request is optional, so it is charged up front like any other and
 * skipped when the minute window, the viewer's share or the day is spent.
 * Only the scores are taken: the phase and the resolution stay what the reply
 * itself said. Anything short of a valid call with at least one valid score,
 * an error or an abort included, leaves the turn unscored.
 */
export async function repairTurnScores(options: {
  history: AiTextMessage[];
  reply: string;
  scenario: Scenario | null;
  viewerKey?: string;
  signal?: AbortSignal;
}): Promise<TurnFeedback | null> {
  if (!(await reserveOptionalAiRequest({ viewerKey: options.viewerKey }))) {
    console.warn("[chat] score repair skipped: no AI budget left for it");
    return null;
  }
  try {
    const call = await generateAiToolCall({
      system: buildScoreRepairPrompt(options.scenario),
      messages: [
        ...options.history,
        { role: "assistant", content: options.reply },
        { role: "user", content: REPAIR_NOTE },
      ],
      maxTokens: REPAIR_MAX_TOKENS,
      route: "chat",
      signal: options.signal,
      budgetViewerKey: options.viewerKey,
      tools: [TURN_FEEDBACK_TOOL],
      toolChoice: { name: TURN_FEEDBACK_TOOL.name },
      // One reserved slot buys one send: a throttle or a rejected field ends
      // the repair rather than retrying it.
      singleAttempt: true,
      _reasoningEffortOverride: "low",
    });
    const feedback = call ? parseTurnFeedbackArguments(call.args) : null;
    if (!feedback || feedback.scores.length === 0) return null;
    return { scores: feedback.scores, resolved: false };
  } catch (error) {
    // The class name only: a provider error can carry request details.
    const name = error instanceof Error ? error.name : "unknown";
    console.warn(`[chat] score repair failed (${name}); the turn stays unscored`);
    return null;
  }
}
