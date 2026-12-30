"use client";

import { useEffect, useRef } from "react";
import { ChatMessage } from "./ChatMessage";
import { ChatInput } from "./ChatInput";
import { SuggestedCommands } from "./SuggestedCommands";
import { useChat } from "@/hooks/useChat";
import { useGameStore } from "@/stores/gameStore";
import { Loader2 } from "lucide-react";
import type { CompatibleCommandType } from "@shared/types/platform";

interface ChatPanelProps {
  onRunCommand?: (command: string, type: CompatibleCommandType) => void;
}

export function ChatPanel({ onRunCommand }: ChatPanelProps) {
  const {
    messages,
    isStreaming,
    sendMessage,
    retryLastMessage,
    canRetryLastMessage,
  } = useChat();
  const scrollRef = useRef<HTMLDivElement>(null);

  // Subscribe to the raw messages array to detect content updates during streaming
  const storeMessages = useGameStore((s) => s.messages);
  const platform = useGameStore((s) => s.scenario?.platform);
  const readyMade = useGameStore((s) => s.readyMade);
  const lastContent = storeMessages[storeMessages.length - 1]?.content;

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [storeMessages.length, lastContent]);

  return (
    <div data-tour="chat-panel" className="flex flex-col h-full">
      <div className="px-4 py-2 border-b border-zinc-700 bg-zinc-800 phone:hidden">
        <h2 className="text-sm font-semibold text-zinc-200">
          Investigation Chat
        </h2>
      </div>
      <SuggestedCommands onRunCommand={onRunCommand} />

      <div
        ref={scrollRef}
        className="flex-1 overflow-y-auto min-h-0 phone:min-h-20 phone:portrait:min-h-[35dvh] phone:basis-[0px]"
      >
        {messages.length === 0 && (
          <div className="flex flex-col items-center justify-center gap-3 h-full text-zinc-600 text-sm px-8 text-center">
            {readyMade && (
              <p className="text-amber-400/90">
                A new incident could not be generated, so this is a ready-made one. You may have played it before.
              </p>
            )}
            <p>Start your investigation by describing what you observe in the incident ticket.</p>
          </div>
        )}
        {messages.map((message) => (
          <ChatMessage
            key={message.id}
            message={message}
            platform={platform}
            onRunCommand={onRunCommand}
          />
        ))}
        {isStreaming && (
          <div className="flex items-center gap-2 px-4 py-2 text-zinc-500 text-xs">
            <Loader2 size={12} className="animate-spin" />
            Dungeon Master is thinking...
          </div>
        )}
      </div>

      {canRetryLastMessage && (
        <div className="border-t border-zinc-700 bg-zinc-900 px-3 pt-3">
          <button
            type="button"
            onClick={retryLastMessage}
            className="rounded-md border border-amber-500/60 px-3 py-1.5 text-sm font-medium text-amber-300 transition-colors hover:bg-amber-500/10"
          >
            Retry last message
          </button>
        </div>
      )}

      <ChatInput onSend={sendMessage} disabled={isStreaming} />
    </div>
  );
}
