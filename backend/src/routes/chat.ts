import { Router, type Request, type Response } from "express";
import { loadKnowledgeSections, queryKnowledgeSections } from "../lib/knowledge";
import { getRuntimePlatformProfile } from "../lib/platform-profiles";
import { buildSystemPrompt, FACT_CHECK_NOTE, TURN_NOTE } from "../lib/prompts/system";
import { getAiReadiness, shouldDegradeOnQuotaExhausted } from "../lib/ai-config";
import {
  AI_BUDGET_HEADER,
  buildAiBudgetEndMessage,
  chargeAiBudget,
  rejectWithAiBudgetRefusal,
} from "../lib/ai-budget";
import { generateMockChatResponse, generateMockTurnFeedback } from "../lib/mock-ai";
import {
  streamAiText,
  getTurnFeedbackMode,
  AiQuotaExhaustedError,
  AiThrottledError,
  AiReasoningRetryEvent,
  AiStreamCutOffEvent,
  AiToolCallEvent,
} from "../lib/ai-runtime";
import { compactHistory, estimateTokens } from "../lib/context-compactor";
import { createPhaseMarkerFallback } from "../lib/phase-marker-fallback";
import { createSolutionGuard, hasRunCommand, LONG_LEAK_WORDS, knowledgeQueryTerms, scenarioForCoach } from "../lib/solution-guard";
import { needsScoreRepair, repairTurnScores } from "../lib/turn-feedback-repair";
import { TURN_FEEDBACK_TOOL, toModelHistoryMessage } from "../lib/turn-feedback-tool";
import { captureBackendRouteError } from "../lib/telemetry/capture";
import { budgetFailureReason, chatFailureReason, logChatFailure } from "../lib/telemetry/game-log";
import { parsePositiveIntEnv } from "../lib/env";
import { getAiViewerKey, getRequestSession } from "../lib/rate-limit";
import { validateSessionScenario } from "../lib/session-scenario";
import {
  SESSION_EXPIRED_MESSAGE,
  buildSessionLimitMessage,
  getSessionAiTurnCap,
} from "../lib/session-limits";
import {
  markSessionLimitReached,
  reserveSessionAiTurn,
  touchSession,
  type ReservedAiTurn,
} from "../lib/session-turns";
import { isPlayerScenario } from "../lib/scenario-validation";
import { describeOpenShiftState } from "../lib/openshift-state-render";
import {
  parseTerminalHistory,
  reportedRenderOptions,
  type ReportedTerminal,
} from "../lib/reported-terminal";
import type { PlayerScenario } from "../../../shared/types/game";
import {
  CHAT_MESSAGE_TOO_LONG_ERROR,
  MAX_CHAT_MESSAGE_CHARS,
  type InvestigationPhase,
} from "../../../shared/types/chat";
import { actsOnCluster } from "../../../shared/clusterActions";
import {
  TURN_FEEDBACK_TOOL_NAME,
  extractOutsideChanges,
  parseTurnFeedbackArguments,
  type TurnFeedback,
} from "../../../shared/types/turn-feedback";

const MAX_CHAT_TOKENS_RAW = Number.parseInt(
  process.env.AI_MAX_CHAT_TOKENS ?? "16384",
  10,
);
const MAX_CHAT_TOKENS =
  Number.isFinite(MAX_CHAT_TOKENS_RAW) && MAX_CHAT_TOKENS_RAW > 0
    ? MAX_CHAT_TOKENS_RAW
    : 16384;
const DEFAULT_CHAT_TIMEOUT_MS = 30000;

export const chatRouter = Router();
const VALID_PHASES: InvestigationPhase[] = [
  "reading",
  "context",
  "facts",
  "theory",
  "action",
];

interface ChatRequestBody extends ReportedTerminal {
  sessionToken: string;
  /**
   * `feedback` is the turn feedback the client recorded for an assistant
   * reply; it is validated before it reaches the model (see
   * toModelHistoryMessage) and never read for scoring.
   */
  messages: { role: "user" | "assistant"; content: string; feedback?: unknown }[];
  scenario: PlayerScenario | null;
  currentPhase: InvestigationPhase;
  /** The player's last terminal entries; see parseTerminalHistory. */
  commandHistory?: unknown;
  /** Whether the player has opened the Dashboard tab in this game. */
  dashboardOpened?: unknown;
  /** Whether a change worked at any time of the game: `commandHistory` holds the last entries only. */
  changed?: unknown;
}

type ChatHistoryMessage = ChatRequestBody["messages"][number];

/**
 * The longest assistant reply kept verbatim in history: well above the replies
 * the prompt asks for, and a bound on what a client can put in the compactor's
 * verbatim tail.
 */
const MAX_HISTORY_ASSISTANT_CHARS = 16_000;
const TRUNCATED_SUFFIX = "\n[truncated]";

/**
 * The newest user message is the turn being sent, so it is refused when it is
 * empty or too long: the player can still change it. Missing counts as empty.
 */
function newestUserMessageError(messages: ChatHistoryMessage[]): string | null {
  const newest = [...messages].reverse().find((message) => message.role === "user");
  if (!newest || newest.content.trim() === "") return "Chat message is empty";
  if (newest.content.length > MAX_CHAT_MESSAGE_CHARS) return CHAT_MESSAGE_TOO_LONG_ERROR;
  return null;
}

/** Cuts at `max` UTF-16 units, one less when that would split a surrogate pair. */
function truncate(content: string, max: number): string {
  const code = content.charCodeAt(max - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? max - 1 : max;
  return content.slice(0, end) + TRUNCATED_SUFFIX;
}

/**
 * History is bounded, never refused: the player can no longer change it, so
 * refusing it would refuse every turn after it. Only the newest `maxMessages`
 * are kept, starting on a user message, and each kept entry is truncated to
 * its role's cap.
 */
function boundHistory(messages: ChatHistoryMessage[], maxMessages: number): ChatHistoryMessage[] {
  let start = Math.max(0, messages.length - maxMessages);
  while (start < messages.length - 1 && messages[start].role !== "user") start += 1;
  return messages.slice(start).map((message) => {
    const max = message.role === "user" ? MAX_CHAT_MESSAGE_CHARS : MAX_HISTORY_ASSISTANT_CHARS;
    if (message.content.length <= max) return message;
    return { ...message, content: truncate(message.content, max) };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sseFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/**
 * A fixed closing message and the flag on which the client ends the game with
 * the score so far.
 */
function writeSessionEnd(res: Response, text: string, detail: Record<string, unknown>): void {
  // Mid-stream the headers are already sent.
  if (!res.headersSent) {
    markSessionLimitReached(res);
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
  }
  res.write(sseFrame({ text }));
  res.write(sseFrame({ sessionLimitReached: true, ...detail }));
  res.write("data: [DONE]\n\n");
  res.end();
}

function getChatTimeoutMs(): number {
  return parsePositiveIntEnv(process.env.AI_CHAT_TIMEOUT_MS, DEFAULT_CHAT_TIMEOUT_MS);
}

class ChatStreamTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Chat streaming timed out after ${timeoutMs}ms`);
    this.name = "ChatStreamTimeoutError";
  }
}

function isTimedOutChatError(
  error: unknown,
  signal: AbortSignal,
  timedOut: boolean,
): boolean {
  return timedOut ||
    error instanceof ChatStreamTimeoutError ||
    (error instanceof Error &&
      error.name === "AbortError" &&
      signal.reason instanceof ChatStreamTimeoutError);
}

chatRouter.post("/", async (req: Request, res: Response) => {
  // Settled in the outer `finally`: kept only once the model streamed text.
  let aiTurn: ReservedAiTurn | null = null;
  try {
    if (!isRecord(req.body)) {
      res.status(400).json({ error: "Invalid request body" });
      return;
    }

    const body = req.body as unknown as ChatRequestBody;
    const { messages, currentPhase } = body;
    const rawScenario = body.scenario;
    if (rawScenario != null && !isPlayerScenario(rawScenario)) {
      res.status(400).json({ error: "Invalid scenario payload" });
      return;
    }
    if (typeof body.sessionToken !== "string" || body.sessionToken.trim() === "") {
      res.status(400).json({ error: "Session token is required" });
      return;
    }
    if (
      !Array.isArray(messages) ||
      messages.some(
        (message) =>
          !isRecord(message) ||
          (message.role !== "user" && message.role !== "assistant") ||
          typeof message.content !== "string",
      )
    ) {
      res.status(400).json({ error: "Invalid chat messages payload" });
      return;
    }
    const newestUserError = newestUserMessageError(messages);
    if (newestUserError) {
      res.status(400).json({ error: newestUserError });
      return;
    }
    if (!VALID_PHASES.includes(currentPhase)) {
      res.status(400).json({ error: "Invalid investigation phase" });
      return;
    }

    const session = await getRequestSession(req, body.sessionToken);
    if (!session || session.used) {
      res.status(403).json({ error: SESSION_EXPIRED_MESSAGE });
      return;
    }
    const scenarioResult = validateSessionScenario(session, rawScenario);
    if (!scenarioResult.ok) {
      res.status(409).json({ error: scenarioResult.error });
      return;
    }
    const scenario = scenarioResult.scenario;
    // Twice the AI turn cap: a session whose every turn was chat holds that
    // many messages at its cap. Turns that spend none (mock mode) can
    // grow it further; only the oldest are dropped then.
    const history = boundHistory(messages, 2 * getSessionAiTurnCap(session.difficulty));
    const profile = getRuntimePlatformProfile(session.platform);

    const readiness = getAiReadiness();
    if (readiness.mockMode) {
      await touchSession(session);
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders();
      // Mock mode reports turn feedback like a model would, so the browser gate
      // covers the scoring path.
      res.write(sseFrame({ text: generateMockChatResponse(session.platform) }));
      res.write(sseFrame({ feedback: generateMockTurnFeedback(currentPhase) }));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (!readiness.ready) {
      logChatFailure("not_configured");
      res.status(503).json({
        error: "AI runtime configuration is invalid",
        details: readiness.reasons,
      });
      return;
    }

    // Charged here, after every branch above that answers without a
    // provider: a malformed payload, an expired session, a scenario
    // mismatch, mock mode and an unready runtime have all returned already,
    // so none of them can spend a slot the provider never saw. Before any
    // prompt is built, because a spent budget can only come back 429 and a
    // 429 here would read as an outage for the rest of the day.
    //
    // The session's own turn cap comes first: a session past its cap ends
    // here with a fixed closing message, without touching the shared budget.
    const turn = await reserveSessionAiTurn(session);
    if (!turn.allowed && turn.reason === "not-live") {
      // Consumed or expired since the read above: the same answer as any
      // invalid session, and no provider call.
      res.status(403).json({ error: SESSION_EXPIRED_MESSAGE });
      return;
    }
    if (!turn.allowed) {
      console.warn(`[chat] session AI turn cap (${turn.cap}) reached; ending the session`);
      writeSessionEnd(res, buildSessionLimitMessage(session.difficulty, turn.cap), {
        aiTurnCap: turn.cap,
      });
      return;
    }
    aiTurn = turn;
    const viewerKey = getAiViewerKey(req, session);
    const budget = await chargeAiBudget(res, { viewerKey });
    if (budget !== "ok") logChatFailure(budgetFailureReason(res.getHeader(AI_BUDGET_HEADER)));
    if (budget === "answered") {
      // Already refused with the structured budget body -- code, scope,
      // resetAt -- which is strictly more than this route could say alone.
      return;
    }
    if (budget === "unavailable" || (budget !== "ok" && !shouldDegradeOnQuotaExhausted())) {
      rejectWithAiBudgetRefusal(res, budget);
      return;
    }
    if (budget !== "ok") {
      console.warn("[chat] AI budget exhausted; ending the session");
      writeSessionEnd(res, buildAiBudgetEndMessage(budget), { degradedReason: "quota_exhausted" });
      return;
    }

    const sections = await loadKnowledgeSections(session.platform);
    const feedbackMode = getTurnFeedbackMode(readiness.provider);
    const withTool = feedbackMode === "tool";
    // The coach sees what the player ran and, for a modelled OpenShift
    // session, the cluster state the command route renders after it. Before
    // the first command that state would hand over findings.
    const terminalHistory = parseTerminalHistory(body.commandHistory, scenario);
    let clusterState: string | null = null;
    if (session.platform === "openshift" && hasRunCommand(terminalHistory)) {
      // A renderer failure costs the coach the state, never the player's message.
      try {
        clusterState = describeOpenShiftState(
          scenario,
          reportedRenderOptions(body, terminalHistory, scenario, Date.now()),
        );
      } catch (error) {
        captureBackendRouteError(req, error, "Chat cluster state replay failed");
      }
    }
    const coachScenario = scenarioForCoach(scenario, terminalHistory);
    const knowledgeBase = queryKnowledgeSections(
      sections,
      knowledgeQueryTerms(scenario, terminalHistory, body.dashboardOpened === true),
      8000,
      history[history.length - 1]?.content,
    );
    const systemPrompt = buildSystemPrompt(
      knowledgeBase,
      coachScenario,
      currentPhase,
      profile,
      feedbackMode,
      { history: terminalHistory, clusterState },
      body.dashboardOpened === true,
    );
    const systemPromptTokens = estimateTokens(systemPrompt);

    const rawMessages = history.map((m) => toModelHistoryMessage(m, feedbackMode));
    const compaction = compactHistory(rawMessages, systemPromptTokens);

    if (compaction.compacted) {
      console.log(
        `[context-compactor] chat: compacted ${compaction.compactedCount}/${compaction.originalCount} messages, ` +
        `tokens ${compaction.estimatedTokensBefore} -> ${compaction.estimatedTokensAfter}`
      );
    }

    const streamController = new AbortController();
    const streamTimeoutMs = getChatTimeoutMs();
    let timedOut = false;
    const streamTimeout = setTimeout(() => {
      timedOut = true;
      streamController.abort(new ChatStreamTimeoutError(streamTimeoutMs));
    }, streamTimeoutMs);
    // `res`, not `req`: a request closes as soon as its body is read, so its
    // "close" has already fired here and says nothing about the player.
    let clientGone = false;
    const onClientClose = () => {
      clientGone = true;
      streamController.abort(new Error("Chat client disconnected"));
    };
    res.on("close", onClientClose);
    if (res.destroyed) onClientClose();

    // After a change that worked, in the Terminal or outside it, the coach may have a fix to confirm.
    const changed =
      body.changed === true ||
      terminalHistory.some(({ command, exitCode }) => !exitCode && actsOnCluster(command)) ||
      history.some(({ role, content }) => role === "assistant" && extractOutsideChanges(content).length > 0);

    const stream = streamAiText({
      maxTokens: MAX_CHAT_TOKENS,
      system: systemPrompt,
      messages: compaction.messages.map((message, at, all) =>
        at === all.length - 1 && message.role === "user"
          ? { ...message, content: message.content + TURN_NOTE + (changed ? "" : FACT_CHECK_NOTE) }
          : message,
      ),
      route: "chat",
      budgetViewerKey: viewerKey,
      cacheKey: scenario?.title ?? "no-scenario",
      signal: streamController.signal,
      ...(withTool ? { tools: [TURN_FEEDBACK_TOOL] } : {}),
      compactionMeta: {
        compacted: compaction.compacted,
        compactedMessageCount: compaction.compactedCount,
      },
    });

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    // Every platform streams chunk-by-chunk. The AKS kubectl-only constraint is
    // enforced by the platform-scoped, CLI-neutral knowledge base and the AKS
    // CLI reminder in the system prompt; a slipped `oc` block is still labelled
    // "not valid for AKS" and made non-runnable by the frontend, and the
    // `/command` route rejects a mismatched CLI with HTTP 409.
    let replyText = "";
    let cutOff = false;
    // The first valid `turn_feedback` call of the reply (streamed in tool
    // mode, a repair in hybrid mode), sent to the client as one `feedback`
    // frame. A second call, or one with arguments that fail validation, is
    // dropped: the client scores a reply once, and an invalid call scores
    // nothing rather than a guess.
    let feedback: TurnFeedback | null = null;
    const phaseFallback = createPhaseMarkerFallback(currentPhase);
    const writePhaseFallback = () => {
      // A phase from the tool call is as good as a marker in the text.
      if (feedback?.phase) return;
      const text = phaseFallback.fallbackChunk();
      if (text) res.write(`data: ${JSON.stringify({ text })}\n\n`);
    };
    // What the player wrote or already has on screen is no secret for the coach to keep.
    const playerTexts = [
      ...history.filter((message) => message.role === "user").map((message) => message.content),
      ...terminalHistory.flatMap(({ output, watchRows = [] }) => [output, ...watchRows]),
    ];
    const guard = createSolutionGuard(scenario, playerTexts, changed ? LONG_LEAK_WORDS : undefined);
    // Markers and score repair work on the sent text, not the model's.
    const writeGuarded = ({ text, leaked }: { text: string; leaked: boolean }): void => {
      if (leaked) console.warn("[chat] reply repeated the hidden scenario description; stopped it");
      if (!text) return;
      phaseFallback.observe(text);
      replyText += text;
      res.write(sseFrame({ text }));
    };
    try {
      for await (const chunk of stream) {
        if (chunk instanceof AiReasoningRetryEvent) {
          res.write(`data: ${JSON.stringify({ reasoning: true })}\n\n`);
          continue;
        }
        if (chunk instanceof AiStreamCutOffEvent) {
          cutOff = true;
          continue;
        }
        if (chunk instanceof AiToolCallEvent) {
          if (feedback || chunk.name !== TURN_FEEDBACK_TOOL_NAME) continue;
          feedback = parseTurnFeedbackArguments(chunk.args);
          if (feedback) {
            feedback = guard.redact(feedback);
            res.write(sseFrame({ feedback }));
          } else {
            console.warn("[chat] turn_feedback call with invalid arguments; the turn is not scored from it");
          }
          continue;
        }
        aiTurn.markAnswered();
        const guarded = guard.push(chunk);
        writeGuarded(guarded);
        if (guarded.leaked) break;
      }
      writeGuarded(guard.end());
      if (!replyText.trim()) logChatFailure("empty_reply");
      else if (cutOff) logChatFailure("cut_off");
      // Hybrid: a reply that came back without a valid score gets one forced
      // turn_feedback call, inside the same timeout and client-close signal.
      if (feedbackMode === "hybrid" && needsScoreRepair(replyText)) {
        feedback = await repairTurnScores({
          history: compaction.messages,
          reply: replyText,
          scenario: coachScenario,
          viewerKey,
          signal: streamController.signal,
        });
        if (feedback) res.write(sseFrame({ feedback: guard.redact(feedback) }));
      }
      writePhaseFallback();
      res.write("data: [DONE]\n\n");
      res.end();
    } catch (error) {
      // Nobody is left to answer, and a player who leaves is not an error.
      if (clientGone) return;
      captureBackendRouteError(req, error, "Chat stream failed");
      if (res.writableEnded || res.destroyed) {
        return;
      }
      const streamTimedOut = isTimedOutChatError(error, streamController.signal, timedOut);
      logChatFailure(chatFailureReason(error, streamTimedOut), error);
      writeGuarded(guard.end());
      // The player keeps whatever the model already said, and reads below it
      // why the game stops here.
      if (
        error instanceof AiQuotaExhaustedError &&
        shouldDegradeOnQuotaExhausted()
      ) {
        console.warn(
          `[chat] AI budget exhausted (${error.scope}); ending the session`,
        );
        const separator = replyText ? "\n\n" : "";
        writeSessionEnd(res, separator + buildAiBudgetEndMessage(error.scope), {
          degradedReason: "quota_exhausted",
        });
        return;
      }
      const errorMessage = streamTimedOut
        ? "Chat stream timed out. Please retry."
        : "Chat stream failed";
      res.write(`data: ${JSON.stringify({ error: errorMessage })}\n\n`);
      res.end();
    } finally {
      clearTimeout(streamTimeout);
      res.off("close", onClientClose);
    }
  } catch (error) {
    const timedOut =
      error instanceof ChatStreamTimeoutError || (error instanceof Error && error.name === "AbortError");
    logChatFailure(chatFailureReason(error, timedOut), error);
    if (timedOut) {
      res.status(504).json({ error: "Chat stream timed out. Please retry." });
      return;
    }
    if (error instanceof AiThrottledError) {
      // Reachable only before the stream is handed its first chunk; once
      // streaming starts the quota path above answers in frames instead.
      res.status(429).json({ error: error.message });
      return;
    }
    captureBackendRouteError(req, error);
    res.status(500).json({ error: "Chat request failed" });
  } finally {
    // Every path that ends without model text -- a budget refusal, a
    // throttle, a timeout or a failure before the first chunk -- hands the turn back here.
    await aiTurn?.settle();
  }
});
