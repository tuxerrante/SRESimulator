import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { OnboardingTour } from "./OnboardingTour";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ accuracy: null })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("stays open when a click misses the card, and closes from its buttons", () => {
  const onComplete = vi.fn();
  const { container } = render(<OnboardingTour onComplete={onComplete} />);

  fireEvent.click(container.querySelector(".inset-0.absolute")!);
  expect(onComplete).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Skip tour" }));
  expect(onComplete).toHaveBeenCalledWith({ completed: false });
});

it("asks for the panel each step points at, forwards and back", () => {
  const onPhonePanelChange = vi.fn();
  render(<OnboardingTour onComplete={vi.fn()} onPhonePanelChange={onPhonePanelChange} />);

  for (let i = 0; i < 5; i++) fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(onPhonePanelChange.mock.calls.flat()).toEqual(["chat", "chat", "tools", "tools", "tools"]);

  for (let i = 0; i < 3; i++) fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(onPhonePanelChange).toHaveBeenLastCalledWith("chat");
});

it("says how often the model behind the Terminal is wrong, when it was measured", async () => {
  vi.stubGlobal("fetch", vi.fn(async () =>
    Response.json({ accuracy: { wrongPercent: 30, misleadingPercent: 3 } })));
  render(<OnboardingTour onComplete={vi.fn()} />);
  for (let i = 0; i < 3; i++) fireEvent.click(screen.getByRole("button", { name: "Next" }));

  expect(screen.getByText("Simulated Terminal")).toBeTruthy();
  await screen.findByText(/about 30% of its outputs had a mistake, and about 3% could mislead you/);
});

it("keeps the note without numbers when they cannot be loaded", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 502 })));
  render(<OnboardingTour onComplete={vi.fn()} />);
  for (let i = 0; i < 3; i++) fireEvent.click(screen.getByRole("button", { name: "Next" }));

  const note = await screen.findByText(/an AI model writes the output of your commands, and it can be wrong/);
  expect(note.textContent).not.toContain("%");
});
