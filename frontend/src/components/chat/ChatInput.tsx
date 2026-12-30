"use client";

import { useState, useRef, useCallback, useId } from "react";
import { Send } from "lucide-react";
import { cn } from "@/lib/utils";
import { MAX_CHAT_MESSAGE_CHARS } from "@shared/types/chat";

// The counter appears once a message is this close to the limit.
const COUNTER_THRESHOLD = Math.floor(MAX_CHAT_MESSAGE_CHARS * 0.8);
const MAX_LABEL = MAX_CHAT_MESSAGE_CHARS.toLocaleString("en-US");

interface ChatInputProps {
  onSend: (message: string) => void;
  disabled?: boolean;
}

/**
 * A message over the limit stays in the box, pasted or typed, so the player
 * can trim it; it cannot be sent until it fits.
 */
export function ChatInput({ onSend, disabled }: ChatInputProps) {
  const [value, setValue] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const counterId = useId();

  const tooLong = value.length > MAX_CHAT_MESSAGE_CHARS;
  const canSend = !disabled && value.trim() !== "" && !tooLong;
  const showCounter = value.length >= COUNTER_THRESHOLD;

  const handleSend = useCallback(() => {
    if (!canSend) return;
    onSend(value);
    setValue("");
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }, [value, canSend, onSend]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setValue(e.target.value);
    const textarea = e.target;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`;
  };

  return (
    <div className="border-t border-zinc-700 p-3 bg-zinc-900">
      <div className="flex items-end gap-2">
        <textarea
          ref={textareaRef}
          value={value}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          placeholder="Describe what you want to investigate..."
          disabled={disabled}
          rows={1}
          aria-label="Message to the Dungeon Master"
          aria-describedby={showCounter ? `${hintId} ${counterId}` : hintId}
          aria-invalid={tooLong || undefined}
          className={cn(
            "flex-1 resize-none phone:max-h-[20dvh] rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2",
            // iOS zooms the page in on a focused field with text under 16px.
            "text-sm pointer-coarse:text-base text-zinc-100 placeholder-zinc-500",
            "pointer-coarse:placeholder:text-sm pointer-coarse:placeholder:whitespace-nowrap",
            "focus:outline-none focus:ring-1 focus:ring-amber-500 focus:border-amber-500",
            "disabled:opacity-50 disabled:cursor-not-allowed",
            tooLong && "border-red-500 focus:ring-red-500 focus:border-red-500"
          )}
        />
        <button
          onClick={handleSend}
          disabled={!canSend}
          className={cn(
            "flex-shrink-0 p-2 rounded-lg transition-colors",
            "bg-amber-600 text-white hover:bg-amber-500",
            "disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-amber-600"
          )}
          title="Send message"
          aria-label="Send message"
        >
          <Send size={18} />
        </button>
      </div>
      <div
        className={cn(
          "mt-1.5 flex items-start justify-between gap-2 text-xs text-zinc-600",
          !showCounter && "phone:hidden"
        )}
      >
        <span id={hintId} className={cn(tooLong && "text-red-400")}>
          {tooLong
            ? `Messages are limited to ${MAX_LABEL} characters. Shorten yours to send it.`
            : "Press Enter to send, Shift+Enter for new line"}
        </span>
        {showCounter && (
          <span
            id={counterId}
            className={cn("flex-shrink-0 tabular-nums", tooLong ? "text-red-400" : "text-zinc-500")}
          >
            {value.length.toLocaleString("en-US")} / {MAX_LABEL}
            <span className="sr-only"> characters</span>
          </span>
        )}
      </div>
      <span role="status" className="sr-only">
        {tooLong ? `Message is over the ${MAX_LABEL} character limit.` : ""}
      </span>
    </div>
  );
}
