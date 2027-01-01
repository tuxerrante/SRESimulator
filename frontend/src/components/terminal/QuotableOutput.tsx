"use client";

import { quoteLine, quotesIn, useChatDraftStore } from "@/stores/chatDraftStore";
import { cn } from "@/lib/utils";

/**
 * Output whose lines a tap adds to the chat message, and a second tap takes
 * out: selecting a long line with a finger is hard. A long press still selects.
 */
export function QuotableOutput({ output }: { output: string }) {
  const quotes = useChatDraftStore((s) => quotesIn(s.draft));
  const toggleQuote = useChatDraftStore((s) => s.toggleQuote);
  const quoted = new Set(quotes.split("\n"));
  const lines = output.split("\n");

  return lines.map((line, index) => {
    const quote = quoteLine(line);
    // The newline stays in the text, so that a copied selection keeps its lines.
    const text = index < lines.length - 1 ? `${line}\n` : line;
    if (!quote) return <span key={index} className="block">{text}</span>;
    const pressed = quoted.has(quote);
    return (
      <span
        key={index}
        role="button"
        tabIndex={-1}
        aria-pressed={pressed}
        onClick={() => {
          if (globalThis.getSelection?.()?.isCollapsed === false) return;
          toggleQuote(line);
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
