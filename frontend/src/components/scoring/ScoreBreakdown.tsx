"use client";

import { useState } from "react";
import { useGameStore } from "@/stores/gameStore";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import {
  clearCompletionTelemetrySent,
  scoreToGrade,
  sendCompletionTelemetryIfNeeded,
} from "@/lib/gameplayTelemetry";
import { requestScenario } from "@/lib/scenario-start";
import { Github } from "@/components/icons/Github";
import { Trophy, Target, Shield, FileText, Crosshair, X, Check, Loader2, ArrowRight } from "lucide-react";

const DIMENSIONS = [
  { key: "efficiency" as const, label: "Efficiency", icon: Target, color: "blue", description: "Number of commands vs optimal path" },
  { key: "safety" as const, label: "Safety", icon: Shield, color: "emerald", description: "Checked dashboards before actions, backed up configs" },
  { key: "documentation" as const, label: "Documentation", icon: FileText, color: "purple", description: "Followed methodology phases in order" },
  { key: "accuracy" as const, label: "Accuracy", icon: Crosshair, color: "amber", description: "Correctly identified root cause" },
];

function notSavedMessage(
  reason: "anonymous" | "leaderboard_off" | "not_ranked" | undefined,
  bestScore: number | undefined,
  signedIn: boolean,
  authConfigured: boolean,
): string {
  switch (reason) {
    case "leaderboard_off":
      return "Score not saved: the leaderboard is off";
    case "not_ranked":
      return bestScore === undefined
        ? "Score not saved: it is not in the top 10"
        : `Score not saved: your best on this leaderboard is still ${bestScore}`;
    case "anonymous":
      if (signedIn) return "Score not saved: this game started before you signed in";
      if (authConfigured) return "Score not saved: sign in with GitHub to enter the leaderboard";
      return "Score not saved: anonymous games do not enter the leaderboard";
    default:
      return "Score not saved";
  }
}

export function ScoreBreakdown() {
  const router = useRouter();
  const score = useGameStore((s) => s.score);
  const scoringEvents = useGameStore((s) => s.scoringEvents);
  const scenario = useGameStore((s) => s.scenario);
  const commandCount = useGameStore((s) => s.commandCount);
  const endedByLimit = useGameStore((s) => s.endedByLimit);
  const sessionToken = useGameStore((s) => s.sessionToken);
  const scoreSent = useGameStore((s) => s.scoreSent);
  const setScoreSent = useGameStore((s) => s.setScoreSent);
  const resetGame = useGameStore((s) => s.resetGame);
  const storedNickname = useGameStore((s) => s.nickname);
  const updateNickname = useGameStore((s) => s.setNickname);
  const viewer = useGameStore((s) => s.viewer);
  const authConfigured = useGameStore((s) => s.authConfigured);
  const startGame = useGameStore((s) => s.startGame);

  const [nickname, setNickname] = useState(storedNickname ?? "");
  const [submitState, setSubmitState] = useState<"idle" | "submitting" | "submitted">(
    scoreSent ? "submitted" : "idle",
  );
  const [submitMessage, setSubmitMessage] = useState("Submitted!");
  const [scoreSaved, setScoreSaved] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [startingNext, setStartingNext] = useState(false);
  const [nextError, setNextError] = useState<string | null>(null);

  const handleClose = () => {
    resetGame();
    router.push("/");
  };

  const grade = scoreToGrade(score.total);

  // Starts a new game with the platform and difficulty just played. It does
  // not submit the score: Save Best Score stays a separate, explicit choice.
  const handleNextScenario = async () => {
    if (!viewer || !scenario || startingNext) return;
    setStartingNext(true);
    setNextError(null);
    try {
      const next = await requestScenario(
        {
          platform: scenario.platform,
          difficulty: scenario.difficulty,
          viewer,
          fingerprintHash: null,
          turnstileToken: null,
        },
        sessionToken,
      );
      startGame(next.scenario, next.sessionToken, next.mode === "degraded");
      router.push("/game");
    } catch (error) {
      setNextError(error instanceof Error ? error.message : "Something went wrong");
      setStartingNext(false);
    }
  };

  const handleSubmit = async () => {
    const callsign = viewer?.githubLogin ?? nickname.trim();
    if (!callsign || submitState !== "idle") return;
    setSubmitState("submitting");
    setSubmitError(null);
    try {
      if (!sessionToken) {
        throw new Error("Session expired. Restart the scenario and try again.");
      }

      const ensureCompletionTelemetry = async (): Promise<void> => {
        const delivered = await sendCompletionTelemetryIfNeeded(useGameStore.getState(), {
          requirePersistenceAck: true,
        });
        if (!delivered) {
          throw new Error("Failed to sync completion telemetry. Please retry.");
        }
      };

      const submitScore = async (): Promise<Response> =>
        fetch("/api/scores", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionToken,
            ...(viewer ? {} : { nickname: callsign }),
          }),
        });

      await ensureCompletionTelemetry();
      let response = await submitScore();
      if (response.status === 409) {
        clearCompletionTelemetrySent(sessionToken);
        await ensureCompletionTelemetry();
        response = await submitScore();
      }

      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error ?? "Submission failed");
      }

      const payload = (await response.json()) as {
        mode?: "ephemeral" | "persistent";
        notSavedReason?: "anonymous" | "leaderboard_off" | "not_ranked";
        bestScore?: number;
      };
      if (!viewer) {
        updateNickname(callsign);
      }
      setSubmitMessage(
        payload.mode !== "ephemeral"
          ? "Persistent best score saved"
          : notSavedMessage(payload.notSavedReason, payload.bestScore, Boolean(viewer), authConfigured)
      );
      setScoreSaved(payload.mode !== "ephemeral");
      setSubmitState("submitted");
      setScoreSent();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Submission failed";
      setSubmitError(message);
      setSubmitState("idle");
    }
  };

  const gradeColor =
    grade === "A" ? "text-emerald-400" :
    grade === "B" ? "text-blue-400" :
    grade === "C" ? "text-amber-400" :
    "text-red-400";

  return (
    <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
      <div className="bg-zinc-900 border border-zinc-700 rounded-xl max-w-lg w-full max-h-[90dvh] flex flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between px-5 py-4 border-b border-zinc-700">
          <div className="flex items-center gap-2">
            <Trophy size={20} className="text-amber-500" />
            <h2 className="font-bold text-zinc-200">{endedByLimit ? "Investigation stopped" : "Investigation Complete"}</h2>
          </div>
          <button
            onClick={handleClose}
            className="text-zinc-500 hover:text-zinc-300 transition-colors"
          >
            <X size={18} />
          </button>
        </div>

        <div className="min-h-0 overflow-y-auto px-5 py-4">
          {scenario && (
            <div className="text-sm text-zinc-400 mb-4">
              Scenario: <span className="text-zinc-200">{scenario.title}</span>
            </div>
          )}
          {endedByLimit && (
            <p className="text-sm text-amber-300 mb-4">
              An AI limit was reached, so the game stopped here. This is your score so far.
            </p>
          )}

          <div className="flex items-center justify-center gap-4 mb-6">
            <div className={cn("text-6xl font-bold", gradeColor)}>{grade}</div>
            <div>
              <div className="text-2xl font-bold text-zinc-200">
                {score.total}/100
              </div>
              <div className="text-xs text-zinc-500">
                {commandCount} commands executed
              </div>
            </div>
          </div>

          <div className="space-y-4 mb-6">
            {DIMENSIONS.map((d) => {
              const Icon = d.icon;
              const value = score[d.key];
              return (
                <div key={d.key}>
                  <div className="flex items-center gap-2 mb-1">
                    <Icon
                      size={14}
                      className={cn(
                        d.color === "blue" && "text-blue-400",
                        d.color === "emerald" && "text-emerald-400",
                        d.color === "purple" && "text-purple-400",
                        d.color === "amber" && "text-amber-400"
                      )}
                    />
                    <span className="text-sm font-medium text-zinc-300">
                      {d.label}
                    </span>
                    <span className="text-sm font-mono text-zinc-400 ml-auto">
                      {value}/25
                    </span>
                  </div>
                  <div className="h-2 bg-zinc-800 rounded-full overflow-hidden mb-1">
                    <div
                      className={cn(
                        "h-full rounded-full transition-all",
                        value >= 20 ? "bg-emerald-500" :
                        value >= 10 ? "bg-amber-500" : "bg-red-500"
                      )}
                      style={{ width: `${(value / 25) * 100}%` }}
                    />
                  </div>
                  <div className="text-xs text-zinc-600">{d.description}</div>
                </div>
              );
            })}
          </div>

          {scoringEvents.length > 0 && (
            <div>
              <h3 className="text-xs font-semibold text-zinc-500 mb-2 uppercase">
                Scoring Events
              </h3>
              <div className="space-y-1 max-h-32 overflow-y-auto">
                {scoringEvents.map((event, i) => (
                  <div
                    key={i}
                    className="flex items-center gap-2 text-xs"
                  >
                    <span
                      className={cn(
                        "font-mono",
                        event.type === "bonus"
                          ? "text-emerald-400"
                          : "text-red-400"
                      )}
                    >
                      {event.type === "bonus" ? "+" : "-"}{event.points}
                    </span>
                    <span className="text-zinc-500">{event.dimension}</span>
                    <span className="text-zinc-400">{event.reason}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="shrink-0 px-5 py-4 border-t border-zinc-700 space-y-3">
          {submitState !== "submitted" ? (
            <div className="space-y-2">
              <div className="flex gap-2">
                {viewer ? (
                  <div className="flex flex-1 items-center rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-sm text-zinc-200">
                    @{viewer.githubLogin}
                  </div>
                ) : (
                  <input
                    type="text"
                    value={nickname}
                    onChange={(e) => setNickname(e.target.value.slice(0, 20))}
                    placeholder="Your callsign"
                    maxLength={20}
                    disabled={submitState === "submitting"}
                    className="min-w-0 flex-1 px-3 py-2 rounded-lg bg-zinc-800 border border-zinc-700 text-sm text-zinc-200 placeholder-zinc-500 focus:outline-none focus:border-amber-600 disabled:opacity-50"
                  />
                )}
                <button
                  type="button"
                  onClick={handleSubmit}
                  disabled={!(viewer?.githubLogin ?? nickname.trim()) || submitState === "submitting" || startingNext}
                  className="px-4 py-2 rounded-lg bg-amber-600 text-white text-sm font-medium hover:bg-amber-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
                >
                  {submitState === "submitting" ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : null}
                  {viewer ? "Save Best Score" : "Finish Trial Run"}
                </button>
              </div>
              {submitError ? (
                <div className="text-xs text-red-400">{submitError}</div>
              ) : null}
            </div>
          ) : (
            <div
              className={cn(
                "flex items-center gap-2 text-sm justify-center py-2",
                scoreSaved ? "text-emerald-400" : "text-zinc-400",
              )}
            >
              {scoreSaved && <Check size={16} />}
              {submitMessage}
            </div>
          )}
          {viewer ? (
            <div className="space-y-1">
              <button
                type="button"
                onClick={handleNextScenario}
                disabled={startingNext || submitState === "submitting"}
                className="w-full py-2 rounded-lg bg-amber-600 text-white text-sm font-medium hover:bg-amber-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
              >
                {startingNext ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <ArrowRight size={14} />
                )}
                {startingNext ? "Starting next scenario..." : "Next scenario"}
              </button>
              {submitState !== "submitted" ? (
                <div className="text-xs text-zinc-500">
                  Save your score first to keep it; the next scenario does not save it.
                </div>
              ) : null}
              {nextError ? (
                <div role="alert" className="text-xs text-red-400">{nextError}</div>
              ) : null}
            </div>
          ) : authConfigured ? (
            <form action="/api/auth/github/login" method="get">
              <button
                type="submit"
                className="w-full py-2 rounded-lg bg-amber-600 text-white text-sm font-medium hover:bg-amber-500 transition-colors flex items-center justify-center gap-2"
              >
                <Github size={16} />
                Sign in with GitHub to keep playing
              </button>
            </form>
          ) : null}
          <button
            type="button"
            onClick={handleClose}
            className="w-full py-2 rounded-lg bg-zinc-800 border border-zinc-700 text-zinc-300 text-sm font-medium hover:bg-zinc-700 transition-colors"
          >
            Back to Scenarios
          </button>
        </div>
      </div>
    </div>
  );
}
