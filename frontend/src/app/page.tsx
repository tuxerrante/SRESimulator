"use client";

import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { useGameStore } from "@/stores/gameStore";
import type { Difficulty } from "@shared/types/game";
import { PLATFORM_PROFILES } from "@shared/types/platform";
import { Shield, Loader2, Trophy, Heart, User, LogOut } from "lucide-react";
import { Github } from "@/components/icons/Github";
import { DifficultyGrid } from "@/components/home/DifficultyGrid";
import { PlatformSelector } from "@/components/home/PlatformSelector";
import { TurnstileWidget } from "@/components/home/TurnstileWidget";
import {
  AiBudgetBanner,
  type AiBudgetSnapshot,
} from "@/components/home/AiBudgetBanner";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { APP_RELEASE_URL, APP_VERSION, REPO_URL } from "@/lib/release";
import { getAnonymousVerificationMessage } from "@/lib/auth/anonymous-verification";
import { collectBrowserFingerprintHash } from "@/lib/auth/fingerprint";
import { requestScenario } from "@/lib/scenario-start";
import { fetchJsonObject } from "@/lib/api-client";
import { usePolledJson } from "@/hooks/usePolledJson";
import { buildSafeRequestId } from "@/lib/telemetry/request-context";
import { captureFrontendError } from "@/lib/telemetry/capture";
import type { GithubAuthUnavailableReason } from "@/lib/auth/github";

const LOCAL_TURNSTILE_TEST_TOKEN = "local-turnstile-test-token";
/** Matches the backend's default upstream-quota cache TTL; polling faster only
 * re-reads the same cached provider numbers. */
const AI_BUDGET_POLL_INTERVAL_MS = 60_000;
/** Floor between reads, so returning to the tab cannot outpace the poll. */
const AI_BUDGET_MIN_REFRESH_MS = 15_000;

export default function HomePage() {
  const router = useRouter();
  const startGame = useGameStore((s) => s.startGame);
  const hydrateGame = useGameStore((s) => s.hydrateGame);
  const openIncident = useGameStore((s) => (s.status === "playing" ? s.scenario : null));
  const nickname = useGameStore((s) => s.nickname);
  const setNickname = useGameStore((s) => s.setNickname);
  const hydrateNickname = useGameStore((s) => s.hydrateNickname);
  const selectedPlatform = useGameStore((s) => s.selectedPlatform);
  const setSelectedPlatform = useGameStore((s) => s.setSelectedPlatform);
  const hydrateSelectedPlatform = useGameStore((s) => s.hydrateSelectedPlatform);
  const viewer = useGameStore((s) => s.viewer);
  const setViewer = useGameStore((s) => s.setViewer);
  const clearViewer = useGameStore((s) => s.clearViewer);
  const [loading, setLoading] = useState<Difficulty | null>(null);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const [adminAnalyticsEnabled, setAdminAnalyticsEnabled] = useState(false);
  const authConfigured = useGameStore((s) => s.authConfigured);
  const setAuthConfigured = useGameStore((s) => s.setAuthConfigured);
  const [authUnavailableReason, setAuthUnavailableReason] =
    useState<GithubAuthUnavailableReason | null>(null);
  const [sessionReady, setSessionReady] = useState(false);
  const [sessionLoadError, setSessionLoadError] = useState(false);
  const [fingerprintHash, setFingerprintHash] = useState<string | null>(null);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileSiteKey, setTurnstileSiteKey] = useState<string | null>(null);
  const [turnstileTestMode, setTurnstileTestMode] = useState(false);
  const hasCallsign = Boolean(nickname);
  const turnstileConfigured = turnstileTestMode || Boolean(turnstileSiteKey);
  const anonymousVerificationMessage = getAnonymousVerificationMessage({
    turnstileConfigured,
    turnstileVerified: Boolean(turnstileToken),
    turnstileTestMode,
  });

  useEffect(() => {
    hydrateGame();
    hydrateNickname();
    hydrateSelectedPlatform();

    void (async () => {
      try {
        const data = (await fetchJsonObject(
          "/api/auth/session",
          { cache: "no-store" },
          "Failed to load player session",
        )) as {
          viewer: {
            kind: "github";
            githubUserId: string;
            githubLogin: string;
            displayName: string;
            avatarUrl: string | null;
          } | null;
          authConfigured: boolean;
          authUnavailableReason?: GithubAuthUnavailableReason | null;
          adminAnalyticsEnabled?: boolean;
          turnstileConfigured?: boolean;
          turnstileSiteKey?: string | null;
          turnstileTestMode?: boolean;
        };

        setSessionLoadError(false);
        setAuthConfigured(data.authConfigured);
        setAuthUnavailableReason(data.authUnavailableReason ?? null);
        setAdminAnalyticsEnabled(Boolean(data.adminAnalyticsEnabled));
        setTurnstileSiteKey(data.turnstileSiteKey ?? null);
        setTurnstileTestMode(Boolean(data.turnstileTestMode));
        if (data.viewer) {
          setViewer(data.viewer);
        } else {
          clearViewer();
        }
      } catch (error) {
        captureFrontendError(error, {
          feature: "auth-session",
          requestId: buildSafeRequestId(),
        });
        setSessionLoadError(true);
        setAuthConfigured(false);
        setAuthUnavailableReason(null);
        setAdminAnalyticsEnabled(false);
        setTurnstileSiteKey(null);
        setTurnstileTestMode(false);
        clearViewer();
      } finally {
        setSessionReady(true);
      }
    })();

    const params = new URLSearchParams(window.location.search);
    if (params.get("error")) {
      const timeoutId = window.setTimeout(() => {
        setError("GitHub sign-in failed. Please try again.");
      }, 0);
      window.history.replaceState({}, "", "/");
      return () => window.clearTimeout(timeoutId);
    }
  }, [clearViewer, hydrateGame, hydrateNickname, hydrateSelectedPlatform, setAuthConfigured, setViewer]);

  // The shared budget is spent by everyone, not by this tab, so a value read
  // once at mount goes stale without anything on this page happening. The
  // banner appears when others spend it and goes when the day rolls over. The
  // floor matters because the endpoint is rate-limited: a tab flipped to and
  // away repeatedly would spend reads describing a budget that cannot have
  // moved in the meantime.
  const aiBudget = usePolledJson<AiBudgetSnapshot>("/api/ai/budget", {
    intervalMs: AI_BUDGET_POLL_INTERVAL_MS,
    minRefreshMs: AI_BUDGET_MIN_REFRESH_MS,
    errorMessage: "Failed to load AI budget",
  });

  useEffect(() => {
    if (!sessionReady || viewer) {
      return;
    }

    let cancelled = false;
    void collectBrowserFingerprintHash()
      .then((hash) => {
        if (!cancelled) {
          setFingerprintHash(hash);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError("Unable to prepare anonymous browser verification.");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [sessionReady, viewer]);

  // On a phone the tapped card can be far below the message.
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [error]);

  const handleSelect = async (difficulty: Difficulty) => {
    if (!sessionReady) {
      setError("Still loading access options. Please wait a moment.");
      return;
    }

    if (sessionLoadError) {
      setError("Unable to load access options. Refresh the page and try again.");
      return;
    }

    if (!viewer && difficulty === "easy" && (!fingerprintHash || !turnstileToken)) {
      setError(
        turnstileTestMode
          ? "Complete local verification to start an anonymous Easy run."
          : "Complete the captcha check to start an anonymous Easy run."
      );
      return;
    }

    setLoading(difficulty);
    setError(null);

    try {
      const { scenario, sessionToken, mode } = await requestScenario(
        {
          platform: selectedPlatform,
          difficulty,
          viewer,
          fingerprintHash,
          turnstileToken,
        },
        useGameStore.getState().sessionToken,
      );
      startGame(scenario, sessionToken, mode === "degraded");
      router.push("/game");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setLoading(null);
    }
  };

  const handleLogout = async () => {
    try {
      const response = await fetch("/api/auth/logout", { method: "POST" });
      if (!response.ok) {
        throw new Error("Failed to sign out");
      }
      clearViewer();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to sign out");
    }
  };

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex flex-col justify-center">
      <div className="flex flex-col items-center justify-center px-6 py-16">
        <div className="mb-4 inline-flex items-center rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-xs font-medium text-amber-200">
          AI-guided incident response training
        </div>
        <div className="flex items-center gap-3 mb-2">
          <Shield size={36} className="text-amber-500" />
          <h1 className="text-4xl font-bold tracking-tight text-zinc-100">SRE Simulator</h1>
        </div>
        <p className="text-zinc-200 text-center mb-2 max-w-xl text-lg">
          Learn to investigate outages before they hit production.
        </p>
        <p className="text-zinc-300 text-sm text-center mb-10 max-w-lg leading-relaxed">
          Select a platform, then a difficulty. The AI Dungeon Master will break
          the session, and your job is to investigate and fix it using the
          proper SRE methodology.
        </p>

        {openIncident && (
          <div className="mb-8 flex w-full max-w-3xl flex-col gap-3 rounded-xl border border-amber-700/50 bg-amber-950/20 p-4 md:flex-row md:items-center md:justify-between">
            <div>
              <div className="text-sm font-semibold text-zinc-100">
                You have an incident in progress: {openIncident.title}
              </div>
              <div className="text-xs text-zinc-400">
                Starting a new one ends it.
              </div>
            </div>
            <Link
              href="/game"
              className="shrink-0 rounded-lg bg-amber-600 px-3 py-2 text-center text-sm font-medium text-white transition-colors hover:bg-amber-500"
            >
              Resume your incident
            </Link>
          </div>
        )}

        {sessionReady && !viewer && (
          <div className="flex items-center gap-2 mb-8 w-full max-w-xs">
            <User size={18} className="text-zinc-500 shrink-0" />
            <input
              type="text"
              value={nickname ?? ""}
              onChange={(e) => setNickname(e.target.value)}
              placeholder="Enter your callsign"
              aria-label="Callsign"
              maxLength={20}
              className="flex-1 px-3 py-2 rounded-lg bg-zinc-900 border border-zinc-700 text-sm text-zinc-200 placeholder-zinc-500 focus:outline-none focus:border-amber-600 transition-colors"
            />
          </div>
        )}
        {sessionReady && !viewer && !hasCallsign && (
          <p className="mb-8 -mt-5 text-xs text-zinc-400">
            Enter a callsign to unlock scenarios.
          </p>
        )}

        <div className="mb-6 w-full max-w-3xl rounded-xl border border-zinc-800 bg-zinc-900/70 p-4">
          {!sessionReady ? (
            <div className="text-sm text-zinc-400">Loading access options...</div>
          ) : sessionLoadError ? (
            <div className="text-sm text-red-300">
              Unable to load access options. Refresh the page to continue.
            </div>
          ) : viewer ? (
            <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
              <div>
                <div className="text-sm font-semibold text-zinc-100">
                  Signed in with GitHub as {viewer.displayName}
                </div>
                <div className="text-xs text-zinc-400">
                  @{viewer.githubLogin} can access all difficulties and keep persistent best scores.
                </div>
              </div>
              <button
                type="button"
                onClick={handleLogout}
                className="inline-flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-sm text-zinc-200 hover:bg-zinc-700 transition-colors"
              >
                <LogOut size={14} />
                Sign out
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
              <div>
                <div className="text-sm font-semibold text-zinc-100">
                  Anonymous trial mode
                </div>
                <div className="text-xs text-zinc-400">
                  Guests can play one Easy scenario per day, shared by everyone on the same network. GitHub login unlocks Medium, Hard, and persistent best scores.
                </div>
              </div>
              {authConfigured ? (
                <form action="/api/auth/github/login" method="get">
                  <button
                    type="submit"
                    className="inline-flex items-center gap-2 rounded-lg bg-amber-600 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-amber-500"
                  >
                    <Github size={16} />
                    Sign in with GitHub
                  </button>
                </form>
              ) : (
                <div className="md:text-right">
                  <button
                    type="button"
                    disabled
                    className="inline-flex cursor-not-allowed items-center gap-2 rounded-lg bg-zinc-800 px-3 py-2 text-sm font-medium text-zinc-500"
                  >
                    <Github size={16} />
                    Sign in with GitHub
                  </button>
                  {authUnavailableReason === "callback_not_verified" ? (
                    <div className="mt-1 max-w-xs text-xs text-amber-300">
                      GitHub sign-in is unavailable for this environment.
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          )}
        </div>

        {!sessionLoadError && !viewer && (
          <div className="mb-6 w-full max-w-3xl rounded-xl border border-zinc-800 bg-zinc-900/70 p-4">
            <div className="mb-3 text-sm font-semibold text-zinc-100">
              Anonymous play
            </div>
            {turnstileTestMode ? (
              <button
                type="button"
                onClick={() => {
                  setTurnstileToken(LOCAL_TURNSTILE_TEST_TOKEN);
                  setError(null);
                }}
                className={cn(
                  "rounded-lg border px-3 py-2 text-xs transition-colors",
                  turnstileToken
                    ? "border-emerald-700/50 bg-emerald-950/30 text-emerald-300"
                    : "border-zinc-700 bg-zinc-950/60 text-zinc-300 hover:bg-zinc-900"
                )}
              >
                {turnstileToken
                  ? "Local test verification enabled"
                  : "Use local test verification"}
              </button>
            ) : turnstileSiteKey ? (
              <TurnstileWidget siteKey={turnstileSiteKey} onTokenChange={setTurnstileToken} />
            ) : (
              <div className="rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-xs text-zinc-500">
                Anonymous guest mode is unavailable until Turnstile is configured.
              </div>
            )}
            {anonymousVerificationMessage && (
              <div className="mt-3 text-xs text-zinc-400">
                {anonymousVerificationMessage}
              </div>
            )}
          </div>
        )}

        <AiBudgetBanner snapshot={aiBudget} />

        <PlatformSelector
          value={selectedPlatform}
          onChange={setSelectedPlatform}
        />

        {error && (
          <div
            ref={errorRef}
            role="alert"
            className="mb-6 scroll-my-4 px-4 py-2 rounded-lg bg-red-950/50 border border-red-800/50 text-red-400 text-sm max-w-md text-center"
          >
            {error}
          </div>
        )}

        <DifficultyGrid
          platform={selectedPlatform}
          viewer={viewer}
          hasCallsign={hasCallsign && sessionReady && !sessionLoadError}
          loadingDifficulty={loading}
          onSelect={handleSelect}
        />

        <Link
          href="/leaderboard"
          className="mt-8 flex items-center gap-2 text-zinc-500 hover:text-amber-400 transition-colors text-sm"
        >
          <Trophy size={16} />
          Hall of Fame
        </Link>

        {loading && (
          <div className="mt-6 flex items-center gap-2 text-zinc-500 text-sm">
            <Loader2 size={14} className="animate-spin" />
            Generating {PLATFORM_PROFILES[selectedPlatform].label} scenario...
          </div>
        )}

      </div>

      <footer className="flex flex-col items-center gap-4 py-6 px-6">
        <a
          href="https://github.com/tuxerrante"
          target="_blank"
          rel="noopener noreferrer"
          className={cn(
            "group flex items-center gap-3 px-5 py-3 rounded-xl border transition-all",
            "border-zinc-800 bg-zinc-900/60 hover:border-amber-700/50 hover:bg-zinc-900"
          )}
        >
          <Github size={20} className="text-zinc-400 group-hover:text-zinc-200 transition-colors" />
          <div className="flex flex-col">
            <span className="text-sm font-semibold text-zinc-300 group-hover:text-zinc-100 transition-colors">
              tuxerrante
            </span>
            <span className="text-[11px] text-zinc-600 group-hover:text-zinc-500 transition-colors flex items-center gap-1">
              Built with <Heart size={10} className="text-red-500/70" /> by Alessandro Affinito
            </span>
          </div>
        </a>

        <div className="text-zinc-500 text-xs text-center">
          SRE Simulator &mdash; Investigation training powered by AI
          <span className="mx-2">&middot;</span>
          <a
            aria-label={`View GitHub release ${APP_VERSION}`}
            href={APP_RELEASE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="underline decoration-zinc-600 underline-offset-2 hover:text-zinc-200 hover:decoration-zinc-300 transition-colors"
          >
            {APP_VERSION}
          </a>
          {adminAnalyticsEnabled ? (
            <>
              <span className="mx-2">&middot;</span>
              <Link href="/admin" className="hover:text-zinc-200 transition-colors">
                Admin Analytics
              </Link>
            </>
          ) : null}
          <span className="mx-2">&middot;</span>
          <Link href="/about" className="hover:text-zinc-200 transition-colors">
            About
          </Link>
          <span className="mx-2">&middot;</span>
          <Link href="/about#privacy" className="hover:text-zinc-200 transition-colors">
            Privacy
          </Link>
          <span className="mx-2">&middot;</span>
          <a
            href={REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-zinc-200 transition-colors"
          >
            Source on GitHub
          </a>
        </div>
      </footer>
    </div>
  );
}
