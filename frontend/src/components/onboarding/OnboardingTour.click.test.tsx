import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { OnboardingTour } from "./OnboardingTour";

afterEach(cleanup);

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

  for (let i = 0; i < 4; i++) fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(onPhonePanelChange.mock.calls.flat()).toEqual(["chat", "chat", "tools", "tools"]);

  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(onPhonePanelChange).toHaveBeenLastCalledWith("chat");
});
