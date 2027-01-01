import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useChatDraftStore } from "@/stores/chatDraftStore";
import { GameLayout } from "./GameLayout";

afterEach(cleanup);

it("shows one panel at a time on a phone and switches between them", () => {
  const onChange = vi.fn();
  const layout = (phonePanel: "chat" | "tools") => (
    <GameLayout
      chatPanel={<p>chat panel</p>}
      rightPanel={<p>tools panel</p>}
      phonePanel={phonePanel}
      onPhonePanelChange={onChange}
    />
  );
  const hiddenOnPhone = (text: string) =>
    screen.getByText(text).parentElement?.classList.contains("max-md:invisible");

  const { rerender } = render(layout("chat"));
  expect(hiddenOnPhone("chat panel")).toBe(false);
  expect(hiddenOnPhone("tools panel")).toBe(true);
  expect(screen.getByRole("button", { name: "Chat" }).getAttribute("aria-pressed")).toBe("true");

  fireEvent.click(screen.getByRole("button", { name: "Tools" }));
  expect(onChange).toHaveBeenCalledWith("tools");

  rerender(layout("tools"));
  expect(hiddenOnPhone("chat panel")).toBe(true);
  expect(hiddenOnPhone("tools panel")).toBe(false);
});

it("says on the Chat switch that a message waits there", () => {
  useChatDraftStore.getState().setDraft("`Status: Rejected`\n");
  const layout = (phonePanel: "chat" | "tools") => (
    <GameLayout chatPanel={null} rightPanel={null} phonePanel={phonePanel} onPhonePanelChange={vi.fn()} />
  );
  const { rerender } = render(layout("tools"));
  expect(screen.queryByText("message not sent yet")).not.toBeNull();
  rerender(layout("chat"));
  expect(screen.queryByText("message not sent yet")).toBeNull();
  useChatDraftStore.getState().setDraft("");
});
