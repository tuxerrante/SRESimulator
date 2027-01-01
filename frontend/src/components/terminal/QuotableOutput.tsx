"use client";

import { useRef, type PointerEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { quoteLine, useChatDraftStore } from "@/stores/chatDraftStore";
import { cn } from "@/lib/utils";

/**
 * Output whose lines a tap adds to the chat message, and a second tap takes
 * out: selecting a long line with a finger is hard. A long press still selects,
 * and a mouse, which selects well, adds nothing.
 */
export function QuotableOutput({ output }: { output: string }) {
  // Only the quotes, so that typing around them renders nothing here.
  const quoted = useChatDraftStore(useShallow((s) => s.draft.split("\n").filter((row) => row.startsWith("`"))));
  const toggleQuote = useChatDraftStore((s) => s.toggleQuote);
  const lines = output.split("\n");
  // The press clears a selection before the click comes, so it is read here.
  const notATap = useRef(false);
  const onPointerDown = (event: PointerEvent) => {
    notATap.current = event.pointerType === "mouse" || globalThis.getSelection?.()?.isCollapsed === false;
  };

  return lines.map((line, index) => {
    const quote = quoteLine(line);
    // The newline stays in the text, so that a copied selection keeps its lines.
    const text = index < lines.length - 1 ? `${line}\n` : line;
    if (!quote) return <span key={index} className="block">{text}</span>;
    const pressed = quoted.includes(quote);
    return (
      <span
        key={index}
        role="button"
        tabIndex={-1}
        aria-pressed={pressed}
        onPointerDown={onPointerDown}
        onClick={() => {
          if (!notATap.current) toggleQuote(quote);
          notATap.current = false;
        }}
        className={cn(
          "block phone:w-max phone:min-w-full active:bg-zinc-800",
          pressed && "bg-amber-500/20 text-amber-200",
        )}
      >
        {text}
      </span>
    );
  });
}
