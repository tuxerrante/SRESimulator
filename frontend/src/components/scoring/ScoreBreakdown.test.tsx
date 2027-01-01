import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Scenario } from "@shared/types/game";
import { ScoreBreakdown } from "./ScoreBreakdown";
import { SAVED_GAME_KEY } from "@/lib/savedGame";
import { useGameStore } from "@/stores/gameStore";

const { push, requestScenario } = vi.hoisted(() => ({
  push: vi.fn(),
  requestScenario: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
}));

vi.mock("@/lib/scenario-start", () => ({ requestScenario }));

vi.mock("@/lib/gameplayTelemetry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/gameplayTelemetry")>()),
  sendCompletionTelemetryIfNeeded: vi.fn().mockResolvedValue(true),
}));

const finishedScenario = {
  id: "finished",
  title: "Finished scenario",
  platform: "aks",
  difficulty: "medium",
} as unknown as Scenario;

describe("ScoreBreakdown", () => {
  beforeEach(() => {
    useGameStore.getState().resetGame();
    useGameStore.setState({
      nickname: "custom-callsign",
      sessionToken: "session-token",
      viewer: {
        kind: "github",
        githubUserId: "12345",
        githubLogin: "octocat",
        displayName: "The Octocat",
        avatarUrl: null,
      },
    });
  });

  afterEach(() => {
    cleanup();
    useGameStore.setState({ nickname: null, viewer: null, authConfigured: false });
    useGameStore.getState().resetGame();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([true, false])("says that an AI limit stopped the game only when it did (%s)", (byLimit) => {
    useGameStore.getState().endGame(byLimit);
    render(<ScoreBreakdown />);

    expect(Boolean(screen.queryByText(/An AI limit was reached/))).toBe(byLimit);
    expect(Boolean(screen.queryByText("Investigation Complete"))).toBe(!byLimit);
  });

  it("displays the GitHub login instead of an editable callsign", () => {
    render(<ScoreBreakdown />);

    expect(screen.getByText("@octocat")).toBeTruthy();
    expect(screen.queryByPlaceholderText("Your callsign")).toBeNull();
  });

  it.each([
    [{ mode: "persistent" }, true, true, "Persistent best score saved"],
    [{ mode: "ephemeral" }, true, true, "Score not saved"],
    [{ mode: "ephemeral", notSavedReason: "leaderboard_off" }, true, true, "Score not saved: the leaderboard is off"],
    [
      { mode: "ephemeral", notSavedReason: "not_ranked" }, true, true,
      "Score not saved: it is not in the top 10",
    ],
    [
      { mode: "ephemeral", notSavedReason: "not_ranked", bestScore: 85 }, true, true,
      "Score not saved: your best on this leaderboard is still 85",
    ],
    [
      { mode: "ephemeral", notSavedReason: "anonymous" }, true, true,
      "Score not saved: this game started before you signed in",
    ],
    [
      { mode: "ephemeral", notSavedReason: "anonymous" }, false, true,
      "Score not saved: sign in with GitHub to enter the leaderboard",
    ],
    [
      { mode: "ephemeral", notSavedReason: "anonymous" }, false, false,
      "Score not saved: anonymous games do not enter the leaderboard",
    ],
  ])("for %j (signed in %s, login on %s) says: %s", async (payload, signedIn, authConfigured, message) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(payload))));
    useGameStore.setState({ authConfigured, ...(signedIn ? {} : { viewer: null }) });

    render(<ScoreBreakdown />);
    fireEvent.click(screen.getByRole("button", { name: signedIn ? "Save Best Score" : "Finish Trial Run" }));

    expect(await screen.findByText(message)).toBeTruthy();
  });

  it("forgets the saved game once its score is sent", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ mode: "persistent" }))));
    useGameStore.setState({ scenario: finishedScenario, status: "completed" });
    expect(sessionStorage.getItem(SAVED_GAME_KEY)).not.toBeNull();

    render(<ScoreBreakdown />);
    fireEvent.click(screen.getByRole("button", { name: "Save Best Score" }));

    await screen.findByText("Persistent best score saved");
    expect(sessionStorage.getItem(SAVED_GAME_KEY)).toBeNull();
    // The home page asks who the player is, which changes the store again.
    act(() => useGameStore.getState().setAuthConfigured(true));
    expect(sessionStorage.getItem(SAVED_GAME_KEY)).toBeNull();
    // Coming back to the game does not offer to send the score again.
    cleanup();
    render(<ScoreBreakdown />);
    expect(screen.queryByRole("button", { name: "Save Best Score" })).toBeNull();
  });

  it("starts the next scenario with the finished game's platform and difficulty", async () => {
    const nextScenario = { ...finishedScenario, id: "next", title: "Next one" } as Scenario;
    requestScenario.mockResolvedValue({ scenario: nextScenario, sessionToken: "next-token", mode: "degraded" });
    useGameStore.setState({ scenario: finishedScenario, status: "completed" });

    render(<ScoreBreakdown />);
    fireEvent.click(screen.getByRole("button", { name: "Next scenario" }));

    await waitFor(() => expect(push).toHaveBeenCalledWith("/game"));
    expect(requestScenario).toHaveBeenCalledWith(
      expect.objectContaining({ platform: "aks", difficulty: "medium" }),
      "session-token",
    );
    expect(useGameStore.getState().scenario?.id).toBe("next");
    expect(useGameStore.getState().sessionToken).toBe("next-token");
    expect(useGameStore.getState().readyMade).toBe(true);
  });

  it("shows the error in the modal when the next scenario cannot start", async () => {
    requestScenario.mockRejectedValue(new Error("Daily limit reached"));
    useGameStore.setState({ scenario: finishedScenario, status: "completed" });

    render(<ScoreBreakdown />);
    fireEvent.click(screen.getByRole("button", { name: "Next scenario" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Daily limit reached");
    expect(push).not.toHaveBeenCalled();
    expect(useGameStore.getState().scenario?.id).toBe("finished");
  });

  it("offers GitHub sign-in instead of the next scenario to an anonymous player", () => {
    useGameStore.setState({ viewer: null, authConfigured: true, scenario: finishedScenario });

    render(<ScoreBreakdown />);

    const signIn = screen.getByRole("button", { name: "Sign in with GitHub to keep playing" });
    expect(signIn.closest("form")?.getAttribute("action")).toBe("/api/auth/github/login");
    expect(screen.queryByRole("button", { name: "Next scenario" })).toBeNull();
    expect(screen.getByRole("button", { name: "Back to Scenarios" })).toBeTruthy();
  });
});
