import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MAX_CHAT_MESSAGE_CHARS } from "@shared/types/chat";
import { useChatDraftStore } from "@/stores/chatDraftStore";
import { ChatInput } from "./ChatInput";

function setup() {
  const onSend = vi.fn();
  render(<ChatInput onSend={onSend} />);
  const textarea = screen.getByPlaceholderText(
    "Describe what you want to investigate...",
  ) as HTMLTextAreaElement;
  const send = screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement;
  const type = (value: string) => fireEvent.change(textarea, { target: { value } });
  return { onSend, textarea, send, type };
}

describe("ChatInput length limit", () => {
  afterEach(cleanup);

  it("shows no counter for a short message, and sends it", () => {
    const { onSend, send, type } = setup();
    type("check the nodes");

    expect(screen.queryByText(/\/ 4,000/)).toBeNull();
    fireEvent.click(send);
    expect(onSend).toHaveBeenCalledWith("check the nodes");
  });

  it("keeps send disabled for an empty or blank message", () => {
    const { send, type } = setup();
    expect(send.disabled).toBe(true);
    type("   \n ");
    expect(send.disabled).toBe(true);
  });

  it("shows the counter near the limit and sends a message of exactly the limit", () => {
    const { onSend, textarea, send, type } = setup();
    type("x".repeat(MAX_CHAT_MESSAGE_CHARS));

    const counter = screen.getByText(/4,000 \/ 4,000/);
    expect(textarea.getAttribute("aria-describedby")).toContain(counter.id);
    expect(textarea.getAttribute("aria-invalid")).toBeNull();
    expect(send.disabled).toBe(false);

    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("x".repeat(MAX_CHAT_MESSAGE_CHARS));
  });

  it("keeps an over-limit paste in the box, explains the limit and will not send it", () => {
    const { onSend, textarea, send, type } = setup();
    type("x".repeat(MAX_CHAT_MESSAGE_CHARS + 1));

    expect(textarea.value).toHaveLength(MAX_CHAT_MESSAGE_CHARS + 1);
    expect(screen.getByText(/4,001 \/ 4,000/)).toBeTruthy();
    expect(textarea.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(/Messages are limited to 4,000 characters/).id).toBe(
      textarea.getAttribute("aria-describedby")?.split(" ")[0],
    );
    expect(screen.getByRole("status").textContent).toBe(
      "Message is over the 4,000 character limit.",
    );
    expect(send.disabled).toBe(true);

    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.click(send);
    expect(onSend).not.toHaveBeenCalled();
  });
});

it("sends a line quoted from the Terminal, and forgets the draft when the game closes", () => {
  const { onSend, textarea, send, type } = setup();
  act(() => useChatDraftStore.getState().toggleQuote("`Status: Rejected`"));
  expect(textarea.value).toBe("`Status: Rejected`\n");
  type(`${textarea.value}why?`);
  fireEvent.click(send);
  expect(onSend).toHaveBeenCalledWith("`Status: Rejected`\nwhy?");
  expect(textarea.value).toBe("");

  type("half a thought");
  cleanup();
  expect(useChatDraftStore.getState().draft).toBe("");
});
