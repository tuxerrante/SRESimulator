import { beforeEach, describe, expect, it } from "vitest";
import { quoteLine, quotesIn, useChatDraftStore } from "./chatDraftStore";

const draft = () => useChatDraftStore.getState().draft;
const { setDraft, toggleQuote } = useChatDraftStore.getState();

describe("quoteLine", () => {
  it.each([
    ["Status:          Ready", "`Status: Ready`"],
    ["  web-1\t1/1   <none>  ", "`web-1 1/1 <none>`"],
    ["use `oc get` here", "`` use `oc get` here ``"],
    ["a ``b`` c", "``` a ``b`` c ```"],
  ])("turns %j into inline code", (line, quote) => expect(quoteLine(line)).toBe(quote));

  it.each(["", "   ", "---", "{"])("leaves out %j, which says nothing", (line) => {
    expect(quoteLine(line)).toBeNull();
  });
});

describe("toggleQuote", () => {
  beforeEach(() => setDraft(""));

  it("puts each line on its own row, ready to write under it", () => {
    toggleQuote("Reason:   Rejected");
    toggleQuote("Status:   False");
    expect(draft()).toBe("`Reason: Rejected`\n`Status: False`\n");
  });

  it("keeps what the player wrote", () => {
    setDraft("Why this?");
    toggleQuote("Status:   False");
    expect(draft()).toBe("Why this?\n\n`Status: False`\n");
    toggleQuote("Status:   False");
    expect(draft().trim()).toBe("Why this?");
  });

  it("empties a message that held only the line", () => {
    toggleQuote("Status: False");
    toggleQuote("Status: False");
    expect(draft()).toBe("");
  });

  it("does nothing for a line without words", () => {
    toggleQuote("----");
    expect(draft()).toBe("");
  });

  it("sees the quotes among the player's words", () => {
    expect(quotesIn("look:\n`a 1`\nand `b` too\n`c`")).toBe("`a 1`\n`c`");
  });
});
