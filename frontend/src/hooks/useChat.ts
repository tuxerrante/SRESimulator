"use client";

import { useCallback, useState } from "react";
import { useGameStore } from "@/stores/gameStore";
import { scoreTurn } from "@/lib/chat-markers";
import { buildTelemetryHeaders } from "@/lib/telemetry/request-context";
import { captureFrontendError } from "@/lib/telemetry/capture";
import {
  ACTOR_REF_HEADER,
  GAME_SESSION_REF_HEADER,
  REQUEST_ID_HEADER,
} from "@shared/telemetry/constants";
import type { ChatMessage } from "@shared/types/chat";
import { sanitizeTurnFeedback, type TurnFeedback } from "@shared/types/turn-feedback";
import { resolutionEfficiencyBonus } from "@/lib/resolutionBonus";
import { buildTerminalContext } from "@/lib/terminalContext";

const TIMEOUT_ERROR_MESSAGE =
  "The request timed out before the Dungeon Master could reply. Please try again.";
const INCOMPLETE_STREAM_MESSAGE =
  "The Dungeon Master's reply was cut off before it finished. Please try again.";

class ChatRequestError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable = false) {
    super(message);
    this.name = "ChatRequestError";
    this.retryable = retryable;
  }
}

function isGatewayTimeout(status: number | null, message: string): boolean {
  return status === 504 || /\b504\b|gateway timeout/i.test(message);
}

function formatGenericChatError(message: string): string {
  const normalized = message.trim().replace(/^Error:\s*/i, "").replace(/[.!?\s]+$/, "");
  const safeMessage = normalized || "Something went wrong";
  return `Error: ${safeMessage}. Please try again.`;
}
function toUserFacingChatError(error: unknown): ChatRequestError {
  if (error instanceof ChatRequestError) return error;

  const message = error instanceof Error ? error.message : "Unknown error";
  if (isGatewayTimeout(null, message)) {
    return new ChatRequestError(TIMEOUT_ERROR_MESSAGE, true);
  }

  return new ChatRequestError(formatGenericChatError(message));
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
  const [retryMessage, setRetryMessage] = useState<string | null>(null);
  const {
    messages,
    isStreaming,
    scenario,
    sessionToken: activeSessionToken,
    currentPhase,
    addMessage,
    updateLastAssistantMessage,
    setLastAssistantFeedback,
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

      setRetryMessage(null);

      const shouldReuseFailedTurn =
        options?.retry === true &&
        messages.length >= 2 &&
        messages[messages.length - 1]?.role === "assistant" &&
        messages[messages.length - 2]?.role === "user" &&
        messages[messages.length - 2]?.content === trimmedContent;

      let chatMessages: Array<{
        role: "user" | "assistant";
        content: string;
        feedback?: TurnFeedback;
      }>;
      // An earlier reply goes back with the turn_feedback call it made, so
      // the model's history shows it calling the tool on every reply.
      const toHistory = (message: ChatMessage) => ({
        role: message.role,
        content: message.content,
        ...(message.feedback ? { feedback: message.feedback } : {}),
      });

      if (shouldReuseFailedTurn) {
        updateLastAssistantMessage("");
        chatMessages = messages.slice(0, -1).map(toHistory);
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
          ...messages.map(toHistory),
          { role: userMessage.role, content: userMessage.content },
        ];
      }
      setStreaming(true);

      let telemetryHeaders: Record<string, string> = {};

      try {
        // The coach sees what the terminal shows and the state it changed.
        const terminalContext = buildTerminalContext(
          useGameStore.getState().terminalEntries,
          Date.now(),
        );
        telemetryHeaders = await buildTelemetryHeaders(activeSessionToken);
        const response = await fetch("/api/chat", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...telemetryHeaders,
          },
          body: JSON.stringify({
            sessionToken: activeSessionToken,
            messages: chatMessages,
            scenario,
            currentPhase,
            ...terminalContext,
            clientTime: Date.now(),
          }),
        });

        if (!response.ok) {
          const raw = await response.text();
          let errorMessage = `Chat request failed (${response.status})`;
          try {
            const err = JSON.parse(raw);
            errorMessage = err.error || errorMessage;
          } catch {
            errorMessage = `Server error (${response.status})`;
          }
          if (isGatewayTimeout(response.status, errorMessage)) {
            throw new ChatRequestError(TIMEOUT_ERROR_MESSAGE, true);
          }
          throw new ChatRequestError(errorMessage);
        }

        const reader = response.body?.getReader();
        if (!reader) throw new Error("No response body");

        const decoder = new TextDecoder();
        let accumulated = "";
        let buffer = "";
        let streamDone = false;
        // The backend ends a session that has spent its AI turns with a fixed
        // closing message and this flag; the game ends exactly as on [RESOLVED].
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
          throw new ChatRequestError(INCOMPLETE_STREAM_MESSAGE, true);
        }

        // Post-stream processing: one verdict per reply, from its
        // turn_feedback call or else from inline markers, never both.
        const turn = scoreTurn(accumulated, toolFeedback);
        if (toolFeedback) setLastAssistantFeedback(toolFeedback);
        if (turn.phase) setPhase(turn.phase);

        const bonus = turn.resolved
          ? resolutionEfficiencyBonus(useGameStore.getState().terminalEntries)
          : null;
        const events = bonus ? [...turn.events, bonus] : turn.events;
        for (const event of events) {
          addScoringEvent(event);
        }
        if (events.length > 0) recalculateScore();

        if (sessionLimitReached || turn.resolved) endGame();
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
        const chatError = toUserFacingChatError(error);
        updateLastAssistantMessage(chatError.message);
        if (chatError.retryable) {
          setRetryMessage(trimmedContent);
        }
      } finally {
        setStreaming(false);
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
