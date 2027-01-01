import { create } from "zustand";

interface ChatDraftStore {
  /** The message the player is writing, not sent yet. */
  draft: string;
  setDraft: (draft: string) => void;
  /** Adds a line quoted by `quoteLine` to the message, or takes it out again. */
  toggleQuote: (quote: string) => void;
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

/** The unsent chat message: the chat edits it, the Terminal adds lines to it. */
export const useChatDraftStore = create<ChatDraftStore>((set) => ({
  draft: "",
  setDraft: (draft) => set({ draft }),
  toggleQuote: (quote) =>
    set(({ draft }) => {
      const lines = draft.split("\n");
      const at = lines.indexOf(quote);
      if (at >= 0) {
        const rest = lines.filter((_, index) => index !== at).join("\n");
        return { draft: rest.trim() ? rest : "" };
      }
      // A blank line between the player's words and the quotes: a list item would take the line in.
      const before = draft.trimEnd();
      const gap = !before ? "" : /(?:^|\n)`.*`$/.test(before) ? "\n" : "\n\n";
      return { draft: `${before}${gap}${quote}\n` };
    }),
}));
