import { create } from "zustand";

interface ChatDraftStore {
  /** The message the player is writing, not sent yet. */
  draft: string;
  setDraft: (draft: string) => void;
  /** Adds a Terminal line to the message, or takes it out again. */
  toggleQuote: (line: string) => void;
}

/** A Terminal line as the chat quotes it: inline code, its column padding collapsed. Null when it says nothing. */
export function quoteLine(line: string): string | null {
  const text = line.trim().replace(/\s+/g, " ");
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  if (!text.includes("`")) return `\`${text}\``;
  const longest = Math.max(...text.match(/`+/g)!.map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence} ${text} ${fence}`;
}

const QUOTE = /^`.*`$/;

/** The lines of the message that are nothing but inline code, as one string: typing around them does not change it. */
export function quotesIn(draft: string): string {
  return draft.split("\n").filter((line) => QUOTE.test(line)).join("\n");
}

/** The unsent chat message: the chat edits it, the Terminal adds lines to it. */
export const useChatDraftStore = create<ChatDraftStore>((set) => ({
  draft: "",
  setDraft: (draft) => set({ draft }),
  toggleQuote: (line) =>
    set(({ draft }) => {
      const quote = quoteLine(line);
      if (!quote) return {};
      const lines = draft.split("\n");
      const at = lines.indexOf(quote);
      if (at >= 0) {
        const rest = lines.filter((_, index) => index !== at).join("\n");
        return { draft: rest.trim() ? rest : "" };
      }
      // A blank line between the player's words and the quotes: a list item would take the line in.
      const before = draft.trimEnd();
      const gap = !before ? "" : QUOTE.test(before.slice(before.lastIndexOf("\n") + 1)) ? "\n" : "\n\n";
      return { draft: `${before}${gap}${quote}\n` };
    }),
}));
