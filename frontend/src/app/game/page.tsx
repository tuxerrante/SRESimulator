"use client";

import { useEffect, useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import { useGameStore } from "@/stores/gameStore";
import { GameLayout, type PhonePanel } from "@/components/layout/GameLayout";
import { ChatPanel } from "@/components/chat/ChatPanel";
import { RightPanel, type RightPanelTab } from "@/components/layout/RightPanel";
import { ScoreBreakdown } from "@/components/scoring/ScoreBreakdown";
import { IncidentTicket } from "@/components/shared/IncidentTicket";
import { OnboardingTour, resetOnboardingTour, hasSeenOnboardingTour } from "@/components/onboarding/OnboardingTour";
import { useCommand } from "@/hooks/useCommand";
import type { CompatibleCommandType } from "@shared/types/platform";
import {
  buildGameplayTelemetryPayload,
  sendCompletionTelemetryIfNeeded,
  sendGameplayTelemetryEvent,
  shouldSendAbandonmentEvent,
} from "@/lib/gameplayTelemetry";

/**
 * A new session (Next scenario starts one without leaving /game) remounts the
 * whole view, so each game opens on the Guide and per-game panel state such as
 * the Dashboard check starts fresh, as when a game starts from the home page.
 */
export default function GamePage() {
  const sessionToken = useGameStore((s) => s.sessionToken);
  return <GameView key={sessionToken ?? "no-session"} />;
}

function GameView() {
  const router = useRouter();
  const scenario = useGameStore((s) => s.scenario);
  const status = useGameStore((s) => s.status);
  const sessionToken = useGameStore((s) => s.sessionToken);
  const hydrateGame = useGameStore((s) => s.hydrateGame);
  const { executeCommand } = useCommand();

  const [activeTab, setActiveTab] = useState<RightPanelTab>("guide");
  const [phonePanel, setPhonePanel] = useState<PhonePanel>("chat");
  const [showTour, setShowTour] = useState(() => !hasSeenOnboardingTour());

  useEffect(() => {
    // After a reload the store is empty and the game comes back from this tab's storage.
    if (!hydrateGame()) router.push("/");
  }, [status, hydrateGame, router]);

  useEffect(() => {
    if (status !== "completed" || !sessionToken) return;
    void sendCompletionTelemetryIfNeeded(useGameStore.getState());
  }, [sessionToken, status]);

  // A reload sends this too, since it looks the same as closing the tab. The
  // game can go on: a later "completed" event replaces it in the analytics.
  useEffect(() => {
    const handlePageHide = () => {
      const state = useGameStore.getState();
      if (!shouldSendAbandonmentEvent(state)) return;

      sendGameplayTelemetryEvent(
        buildGameplayTelemetryPayload(state, "abandoned"),
      );
    };

    window.addEventListener("pagehide", handlePageHide);
    return () => {
      window.removeEventListener("pagehide", handlePageHide);
    };
  }, []);

  const handleTourComplete = useCallback(({ completed }: { completed: boolean }) => {
    setShowTour(false);
    setPhonePanel("chat");
    if (completed) setActiveTab("guide");
  }, []);

  const handleTourRestart = useCallback(() => {
    resetOnboardingTour();
    setShowTour(true);
  }, []);

  if (!scenario) return null;

  // A game opens on the Guide; running a command shows its output.
  const handleRunCommand = (command: string, type: CompatibleCommandType) => {
    setActiveTab("terminal");
    setPhonePanel("tools");
    executeCommand(command, type);
  };

  return (
    <>
      <GameLayout
        phonePanel={phonePanel}
        onPhonePanelChange={setPhonePanel}
        onTourRestart={handleTourRestart}
        chatPanel={
          <div className="flex flex-col h-full bg-zinc-900 border-r border-zinc-700">
            <IncidentTicket ticket={scenario.incidentTicket} forceOpen={showTour} />
            {/* On a short screen the ticket shrinks before the messages or the input do. */}
            <div className="flex-1 min-h-0 phone:min-h-fit">
              <ChatPanel onRunCommand={handleRunCommand} />
            </div>
          </div>
        }
        rightPanel={
          <RightPanel activeTab={activeTab} onTabChange={setActiveTab} />
        }
      />
      {status === "completed" && <ScoreBreakdown />}
      {showTour && (
        <OnboardingTour onComplete={handleTourComplete} onPhonePanelChange={setPhonePanel} />
      )}
    </>
  );
}
