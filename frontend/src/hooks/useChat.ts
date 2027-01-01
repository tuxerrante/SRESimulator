"use client";

import { useCallback } from "react";
import { useGameStore, type ReplyFailureKind } from "@/stores/gameStore";
import { scoreTurn } from "@/lib/chat-markers";
import { buildTelemetryHeaders } from "@/lib/telemetry/request-context";
import { captureFrontendError } from "@/lib/telemetry/capture";
import {
  ACTOR_REF_HEADER,
  GAME_SESSION_REF_HEADER,
  REQUEST_ID_HEADER,
} from "@shared/telemetry/constants";
import { MAX_CHAT_REQUEST_BYTES, type ChatMessage } from "@shared/types/chat";
import { sanitizeTurnFeedback, type TurnFeedback } from "@shared/types/turn-feedback";
import { closesTooEarly, resolutionBonuses, somethingChanged } from "@/lib/resolutionBonus";
import { REPLY_CUT_OFF_MESSAGE } from "@/lib/savedGame";
import { CONNECTION_LOST_MESSAGE } from "@/lib/api-client";
import { buildTerminalContext } from "@/lib/terminalContext";

const TIMEOUT_ERROR_MESSAGE =
  "The request timed out before the Dungeon Master could reply. Please try again.";
const RATE_LIMITED_MESSAGE = "Too many requests right now. Please try again in a moment.";
const CONVERSATION_TOO_LARGE_MESSAGE =
  "This conversation has grown too large to send. Please start a new incident.";
// A quarter under the chat route's body limit, so a turn near it still fits.
const CHAT_REQUEST_BYTE_BUDGET = Math.floor(MAX_CHAT_REQUEST_BYTES * 0.75);
// A wait this long is a spent daily or per-viewer budget: no retry is offered.
const MAX_RETRYABLE_WAIT_SECONDS = 3600;

type ChatHistoryEntry = {
  role: "user" | "assistant";
  content: string;
  feedback?: TurnFeedback;
};

function jsonByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/**
 * Drops the oldest history until the request fits the byte budget, so a long
 * game cannot outgrow the body limit. The newest message is always kept, and
 * a trimmed history starts on a user message.
 */
function fitToByteBudget(messages: ChatHistoryEntry[], baseBytes: number): ChatHistoryEntry[] {
  // One byte per entry for the comma between array elements.
  const sizes = messages.map((message) => jsonByteLength(message) + 1);
  let total = baseBytes + sizes.reduce((sum, size) => sum + size, 0);
  let start = 0;
  while (start < messages.length - 1 && total > CHAT_REQUEST_BYTE_BUDGET) {
    total -= sizes[start];
    start += 1;
  }
  while (start > 0 && start < messages.length - 1 && messages[start].role !== "user") {
    start += 1;
  }
  return messages.slice(start);
}

class ChatRequestError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
    readonly kind: ReplyFailureKind = "server",
  ) {
    super(message);
    this.name = "ChatRequestError";
  }
}

function isGatewayTimeout(status: number | null, message: string): boolean {
  return status === 504 || /\b504\b|gateway timeout/i.test(message);
}

/**
 * A refusal with a wait shows the server's own text. A wait under an hour is quoted and
 * offered as a retry; a longer one is a spent daily or per-viewer budget,
 * whose text already says "tomorrow", so no retry is offered.
 */
function rateLimitedError(serverMessage: string | null, retryAfter: string | null): ChatRequestError {
  const base = serverMessage?.trim() || RATE_LIMITED_MESSAGE;
  const raw = retryAfter?.trim() ?? "";
  const seconds = /^\d+$/.test(raw)
    ? Number(raw)
    : Math.ceil((Date.parse(raw) - Date.now()) / 1000);
  if (!Number.isFinite(seconds) || seconds <= 0) return new ChatRequestError(base, true, "rate_limited");
  if (seconds >= MAX_RETRYABLE_WAIT_SECONDS) return new ChatRequestError(base, false, "rate_limited");
  const minutes = Math.ceil(seconds / 60);
  const wait = seconds < 60
    ? `${seconds} second${seconds === 1 ? "" : "s"}`
    : `about ${minutes} minute${minutes === 1 ? "" : "s"}`;
  return new ChatRequestError(`${base} You can retry in ${wait}.`, true, "rate_limited");
}

function formatGenericChatError(message: string): string {
  const normalized = message.trim().replace(/^Error:\s*/i, "").replace(/[.!?\s]+$/, "");
  const safeMessage = normalized || "Something went wrong";
  return `Error: ${safeMessage}. Please try again.`;
}
function toUserFacingChatError(error: unknown): ChatRequestError {
  if (error instanceof ChatRequestError) return error;

  // fetch and the stream reader report a lost connection as a TypeError.
  if (error instanceof TypeError) return new ChatRequestError(CONNECTION_LOST_MESSAGE, true, "connection");

  const message = error instanceof Error ? error.message : "Unknown error";
  if (isGatewayTimeout(null, message)) {
    return new ChatRequestError(TIMEOUT_ERROR_MESSAGE, true, "timeout");
  }

  return new ChatRequestError(formatGenericChatError(message), true);
}

function getNextSseEvent(buffer: string): { data: string; rest: string } | null {
  const normalizedBuffer = buffer.replace(/\r\n/g, "\n");
  const separatorIndex = normalizedBuffer.indexOf("\n\n");
  if (separatorIndex === -1) {
    return null;
  }

  const rawEvent = normalizedBuffer.slice(0, separatorIndex);
  const data = rawEvent
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6))
    .join("\n");

  return {
    data,
    rest: normalizedBuffer.slice(separatorIndex + 2),
  };
}

export function useChat() {
  const {
    messages,
    retryMessage,
    isStreaming,
    scenario,
    sessionToken: activeSessionToken,
    currentPhase,
    addMessage,
    updateLastAssistantMessage,
    setLastAssistantFeedback,
    setLastTurnFailed,
    recordReplyFailure,
    setRetryMessage,
    setStreaming,
    setPhase,
    addScoringEvent,
    recalculateScore,
    endGame,
  } = useGameStore();

  const sendMessage = useCallback(
    async (content: string, options?: { retry?: boolean }) => {
      const trimmedContent = content.trim();
      if (isStreaming || !trimmedContent) return;

      // Kept until the reply is complete, so a reload can offer it again.
      setRetryMessage(trimmedContent);

      const shouldReuseFailedTurn =
        options?.retry === true &&
        messages.length >= 2 &&
        messages[messages.length - 1]?.role === "assistant" &&
        messages[messages.length - 2]?.role === "user" &&
        messages[messages.length - 2]?.content === trimmedContent;

      let chatMessages: ChatHistoryEntry[];
      // An earlier reply goes back with the turn_feedback call it made, so
      // the model's history shows it calling the tool on every reply.
      const toHistory = (message: ChatMessage): ChatHistoryEntry => ({
        role: message.role,
        content: message.content,
        ...(message.feedback ? { feedback: message.feedback } : {}),
      });
      // A turn that ended in an error is left out: the model never answered
      // it, and resending it (an oversized paste, say) would fail every turn
      // after it the same way.
      const history = (list: ChatMessage[]) =>
        list.filter((message) => !message.failed).map(toHistory);

      if (shouldReuseFailedTurn) {
        updateLastAssistantMessage("");
        setLastTurnFailed(false);
        chatMessages = [
          ...history(messages.slice(0, -2)),
          { role: "user", content: trimmedContent },
        ];
      } else {
        const userMessage: ChatMessage = {
          id: crypto.randomUUID(),
          role: "user",
          content: trimmedContent,
          timestamp: Date.now(),
        };
        addMessage(userMessage);

        const assistantMessage: ChatMessage = {
          id: crypto.randomUUID(),
          role: "assistant",
          content: "",
          timestamp: Date.now(),
        };
        addMessage(assistantMessage);

        chatMessages = [
          ...history(messages),
          { role: userMessage.role, content: userMessage.content },
        ];
      }
      setStreaming(true);

      // The player can leave by the arrow and start another game before this
      // reply ends: the rest of it must not reach the new game.
      const gameChanged = () => useGameStore.getState().sessionToken !== activeSessionToken;
      let telemetryHeaders: Record<string, string> = {};

      try {
        telemetryHeaders = await buildTelemetryHeaders(activeSessionToken);
        const requestBase = {
          sessionToken: activeSessionToken,
          scenario,
          currentPhase,
          dashboardOpened: useGameStore.getState().checkedDashboard,
          changed: somethingChanged(useGameStore.getState()),
          // The coach sees what the terminal shows and the state it changed.
          ...buildTerminalContext(useGameStore.getState().terminalEntries, useGameStore.getState().messages),
        };
        const response = await fetch("/api/chat", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...telemetryHeaders,
          },
          body: JSON.stringify({
            ...requestBase,
            messages: fitToByteBudget(chatMessages, jsonByteLength({ ...requestBase, messages: [] })),
          }),
        });

        if (!response.ok) {
          const raw = await response.text();
          let errorMessage = `Chat request failed (${response.status})`;
          let serverError: string | null = null;
          try {
            const err = JSON.parse(raw);
            serverError = typeof err.error === "string" ? err.error : null;
            errorMessage = err.error || errorMessage;
          } catch {
            errorMessage = `Server error (${response.status})`;
          }
          if (isGatewayTimeout(response.status, errorMessage)) {
            throw new ChatRequestError(TIMEOUT_ERROR_MESSAGE, true, "timeout");
          }
          if (response.status === 413) {
            throw new ChatRequestError(CONVERSATION_TOO_LARGE_MESSAGE, false, "too_large");
          }
          // A 503 with a wait is an outage the server expects to be short.
          if (response.status === 429 || response.headers.has("Retry-After")) {
            throw rateLimitedError(serverError, response.headers.get("Retry-After"));
          }
          throw new ChatRequestError(errorMessage, response.status >= 500);
        }

        const reader = response.body?.getReader();
        if (!reader) throw new Error("No response body");

        const decoder = new TextDecoder();
        let accumulated = "";
        let buffer = "";
        let streamDone = false;
        // The backend ends a session that has spent its AI turns, or the shared
        // AI budget, with a fixed closing message and this flag; the game ends exactly as on [RESOLVED].
        let sessionLimitReached = false;
        // The reply's turn_feedback call, from its single `feedback` frame.
        // Applied only once the stream has finished cleanly, like inline
        // markers, so a reply that fails part-way scores nothing.
        let toolFeedback: TurnFeedback | null = null;

        const processBufferedEvents = () => {
          while (true) {
            const event = getNextSseEvent(buffer);
            if (!event) return;

            buffer = event.rest;
            const data = event.data;
            if (!data) continue;

            if (data === "[DONE]") {
              streamDone = true;
              return;
            }

            try {
              const parsed = JSON.parse(data);
              if (parsed.error) throw new Error(parsed.error);
              if (parsed.sessionLimitReached === true) {
                sessionLimitReached = true;
                continue;
              }
              if (parsed.feedback !== undefined) {
                toolFeedback ??= sanitizeTurnFeedback(parsed.feedback);
                continue;
              }
              if (parsed.reasoning) {
                updateLastAssistantMessage("_The AI is thinking deeper..._");
                continue;
              }
              if (parsed.text) {
                accumulated += parsed.text;
                updateLastAssistantMessage(accumulated);
              }
            } catch (e) {
              throw e;
            }
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (gameChanged()) {
            void reader.cancel();
            return;
          }
          if (done) {
            buffer += decoder.decode();
            processBufferedEvents();
            break;
          }

          buffer += decoder.decode(value, { stream: true });
          processBufferedEvents();
          if (streamDone) break;
        }

        // A stream that closed before [DONE] is an unfinished turn: nothing
        // it carried, feedback included, is scored or ends the game.
        if (!streamDone) {
          throw new ChatRequestError(REPLY_CUT_OFF_MESSAGE, true, "cut_off");
        }

        // Post-stream processing: one verdict per reply, from its
        // turn_feedback call or else from inline markers, never both.
        const turn = scoreTurn(accumulated, toolFeedback);
        const resolved = turn.resolved && !closesTooEarly(accumulated, useGameStore.getState());
        // Taken out of the history too, or the mentor would read that the game is over.
        if (turn.resolved && !resolved) updateLastAssistantMessage(accumulated.replaceAll("[RESOLVED]", "").trimEnd());
        // The callback above assigns it, which the compiler does not see.
        const feedback = toolFeedback as TurnFeedback | null;
        if (feedback) setLastAssistantFeedback({ ...feedback, resolved: feedback.resolved && resolved });
        if (turn.phase) setPhase(turn.phase);

        for (const event of turn.events) addScoringEvent(event);
        // Paid once: the game ends below, and a game that has ended pays nothing.
        if (resolved) resolutionBonuses(useGameStore.getState()).forEach(addScoringEvent);
        recalculateScore();

        if (sessionLimitReached || resolved) endGame(!resolved);
        setRetryMessage(null);
      } catch (error) {
        captureFrontendError(error, {
          feature: "chat",
          phase: currentPhase,
          difficulty: scenario?.difficulty,
          platform: scenario?.platform,
          requestId: telemetryHeaders[REQUEST_ID_HEADER],
          actorRef: telemetryHeaders[ACTOR_REF_HEADER],
          gameSessionRef: telemetryHeaders[GAME_SESSION_REF_HEADER],
        });
        if (gameChanged()) return;
        const chatError = toUserFacingChatError(error);
        updateLastAssistantMessage(chatError.message);
        setLastTurnFailed(true);
        recordReplyFailure(chatError.kind);
        if (!chatError.retryable) setRetryMessage(null);
      } finally {
        if (!gameChanged()) setStreaming(false);
      }
    },
    [
      messages,
      isStreaming,
      scenario,
      activeSessionToken,
      currentPhase,
      addMessage,
      updateLastAssistantMessage,
      setLastAssistantFeedback,
      setLastTurnFailed,
      recordReplyFailure,
      setRetryMessage,
      setStreaming,
      setPhase,
      addScoringEvent,
      recalculateScore,
      endGame,
    ]
  );

  const retryLastMessage = useCallback(() => {
    if (!retryMessage || isStreaming) return;
    void sendMessage(retryMessage, { retry: true });
  }, [retryMessage, isStreaming, sendMessage]);

  return {
    messages,
    isStreaming,
    sendMessage,
    retryLastMessage,
    canRetryLastMessage: Boolean(retryMessage) && !isStreaming,
  };
}
