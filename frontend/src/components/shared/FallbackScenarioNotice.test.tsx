import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FallbackScenarioNotice } from "./FallbackScenarioNotice";
import { useGameStore } from "@/stores/gameStore";
import type { Scenario } from "@shared/types/game";

const scenario = { id: "s", title: "t", platform: "openshift", difficulty: "easy" } as unknown as Scenario;

describe("FallbackScenarioNotice", () => {
  afterEach(() => {
    cleanup();
    useGameStore.getState().resetGame();
  });

  it("shows only for a catalog fallback and can be dismissed", () => {
    render(<FallbackScenarioNotice />);
    act(() => useGameStore.getState().startGame(scenario, "generated"));
    expect(screen.queryByRole("status")).toBeNull();

    act(() => useGameStore.getState().startGame(scenario, "fallback", true));
    expect(screen.getByRole("status").textContent).toContain("could not be generated");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(screen.queryByRole("status")).toBeNull();
  });
});
