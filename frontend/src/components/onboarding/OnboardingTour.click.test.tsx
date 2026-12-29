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
