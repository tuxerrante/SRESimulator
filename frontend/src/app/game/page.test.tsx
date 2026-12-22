import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import GamePage from "./page";
import { useGameStore } from "@/stores/gameStore";
import type { Scenario } from "@shared/types/game";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/layout/GameLayout", () => ({
  GameLayout: ({ rightPanel }: { rightPanel: React.ReactNode }) => <div>{rightPanel}</div>,
}));
vi.mock("@/components/onboarding/OnboardingTour", () => ({
  OnboardingTour: () => null,
  resetOnboardingTour: vi.fn(),
  hasSeenOnboardingTour: () => true,
}));
vi.mock("@/components/guide/GuidePanel", () => ({ GuidePanel: () => null }));
vi.mock("@/hooks/useCommand", () => ({ useCommand: () => ({ executeCommand: vi.fn() }) }));

const scenario = {
  id: "s",
  platform: "openshift",
  title: "Machine loss",
  difficulty: "easy",
  description: "",
  incidentTicket: {
    id: "i", severity: "Sev2", title: "t", description: "", customerImpact: "",
    reportedTime: "2026-12-22T10:00:00Z", clusterName: "c", region: "eastus",
  },
  clusterContext: {
    name: "c", version: "4.21.0", region: "eastus", nodeCount: 6, status: "degraded",
    recentEvents: [], alerts: [], upgradeHistory: [],
  },
} as Scenario;

describe("GamePage", () => {
  afterEach(() => {
    cleanup();
    useGameStore.getState().resetGame();
  });

  it("opens a new game on the Guide", () => {
    useGameStore.getState().startGame(scenario, "session-token");
    render(<GamePage />);
    expect(screen.getByRole("button", { name: "Guide" }).className).toContain("border-purple-500");
    expect(screen.getByRole("button", { name: "Terminal" }).className).toContain("border-transparent");
  });
});
