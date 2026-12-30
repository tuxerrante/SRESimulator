import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import GamePage from "./page";
import { SAVED_GAME_KEY } from "@/lib/savedGame";
import { useGameStore } from "@/stores/gameStore";
import type { Scenario } from "@shared/types/game";

const { executeCommand, push } = vi.hoisted(() => ({ executeCommand: vi.fn(), push: vi.fn() }));

// One router for every render, as in Next.
const router = { push };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/components/layout/GameLayout", () => ({
  GameLayout: ({ chatPanel, rightPanel, phonePanel }: { chatPanel: React.ReactNode; rightPanel: React.ReactNode; phonePanel: string }) => (
    <div data-testid="layout" data-phone-panel={phonePanel}>
      {chatPanel}
      {rightPanel}
    </div>
  ),
}));
vi.mock("@/components/chat/ChatPanel", () => ({
  ChatPanel: ({ onRunCommand }: { onRunCommand: (command: string, type: "oc") => void }) => (
    <button onClick={() => onRunCommand("oc get nodes", "oc")}>run</button>
  ),
}));
vi.mock("@/components/onboarding/OnboardingTour", () => ({
  OnboardingTour: () => null,
  resetOnboardingTour: vi.fn(),
  hasSeenOnboardingTour: () => true,
}));
vi.mock("@/components/guide/GuidePanel", () => ({ GuidePanel: () => null }));
vi.mock("@/hooks/useCommand", () => ({ useCommand: () => ({ executeCommand }) }));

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
    executeCommand.mockClear();
    push.mockClear();
    useGameStore.getState().resetGame();
  });

  it("opens a new game on the Guide", () => {
    useGameStore.getState().startGame(scenario, "session-token");
    render(<GamePage />);
    expect(screen.getByRole("button", { name: "Guide" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Terminal" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("comes back to the game after a reload", () => {
    useGameStore.getState().startGame(scenario, "session-token");
    const saved = sessionStorage.getItem(SAVED_GAME_KEY);
    // A reload empties the store and keeps the tab's storage.
    useGameStore.getState().resetGame();
    sessionStorage.setItem(SAVED_GAME_KEY, saved ?? "");

    render(<GamePage />);

    expect(screen.getByRole("button", { name: "run" })).toBeTruthy();
    expect(useGameStore.getState().sessionToken).toBe("session-token");
    expect(push).not.toHaveBeenCalled();
  });

  it("goes home when no game was saved", () => {
    render(<GamePage />);
    expect(push).toHaveBeenCalledWith("/");
  });

  it("switches to the Terminal when a command is run", () => {
    useGameStore.getState().startGame(scenario, "session-token");
    render(<GamePage />);
    expect(screen.getByTestId("layout").dataset.phonePanel).toBe("chat");
    fireEvent.click(screen.getByRole("button", { name: "run" }));
    expect(screen.getByTestId("layout").dataset.phonePanel).toBe("tools");
    expect(screen.getByRole("button", { name: "Terminal" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Guide" }).getAttribute("aria-pressed")).toBe("false");
    expect(executeCommand).toHaveBeenCalledWith("oc get nodes", "oc");
  });
});
