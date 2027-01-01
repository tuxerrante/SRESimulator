import { create } from "zustand";
import type { ChatMessage, InvestigationPhase } from "@shared/types/chat";
import type { PlayerScenario, GameStatus } from "@shared/types/game";
import {
  DEFAULT_PLATFORM_ID,
  isPlatformId,
  type PlatformId,
} from "@shared/types/platform";
import type { TerminalEntry } from "@shared/types/terminal";
import type { Score, ScoringEvent } from "@shared/types/scoring";
import type { TurnFeedback } from "@shared/types/turn-feedback";
import { getViewerAccessPolicy } from "@shared/auth/access";
import type { GithubViewer, ViewerAccessPolicy } from "@shared/auth/viewer";
import {
  MAX_SCORING_EVENTS,
  computeScore,
  normalizeScoringEvent,
} from "@shared/types/scoring";
import { rememberScenarioTitle } from "@/lib/recent-scenarios";
import { REPLY_CUT_OFF_MESSAGE, clearSavedGame, loadSavedGame, replyWasCut, saveGame } from "@/lib/savedGame";

const NICKNAME_KEY = "sre-nickname";
const PLATFORM_KEY = "sre-platform";
const MAX_ANONYMOUS_NICKNAME_LENGTH = 20;

function loadNickname(): string | null {
  try {
    return globalThis.localStorage?.getItem(NICKNAME_KEY) ?? null;
  } catch {
    return null;
  }
}

function normalizeNickname(name: string): string | null {
  const normalized = name.trim().slice(0, MAX_ANONYMOUS_NICKNAME_LENGTH);
  return normalized || null;
}

/** Why the player's message got no complete reply, as the browser saw it. */
export type ReplyFailureKind =
  | "timeout"
  | "rate_limited"
  | "connection"
  | "cut_off"
  | "too_large"
  | "server";

interface GameState {
  // Player identity (persisted in localStorage, never sent to LLM)
  nickname: string | null;
  setNickname: (name: string) => void;
  hydrateNickname: () => void;

  // Authenticated viewer
  viewer: GithubViewer | null;
  accessPolicy: ViewerAccessPolicy;
  setViewer: (viewer: GithubViewer) => void;
  clearViewer: () => void;
  /** Whether GitHub sign-in is available on this origin, from GET /api/auth/session. */
  authConfigured: boolean;
  setAuthConfigured: (configured: boolean) => void;

  // Session
  status: GameStatus;
  selectedPlatform: PlatformId;
  scenario: PlayerScenario | null;
  sessionToken: string | null;
  /** The AI could not write a new incident, so this one comes from the catalog. */
  readyMade: boolean;
  startTime: number | null;
  endTime: number | null;
  /** The game stopped because an AI limit was reached, not because it was solved. */
  endedByLimit: boolean;
  /** The score was sent, which spends the session: the game is not saved any more. */
  scoreSent: boolean;
  setSelectedPlatform: (platform: PlatformId) => void;
  hydrateSelectedPlatform: () => void;

  // Chat
  messages: ChatMessage[];
  /** The player's message whose reply is missing, to offer it again. */
  retryMessage: string | null;
  /** Failed replies in this game, retries included, and why the last one failed. */
  failedReplies: number;
  lastReplyFailure: ReplyFailureKind | null;
  isStreaming: boolean;

  // Investigation phase
  currentPhase: InvestigationPhase;
  phaseHistory: InvestigationPhase[];
  checkedDashboard: boolean;

  // Terminal
  terminalEntries: TerminalEntry[];
  commandCount: number;
  isExecuting: boolean;


  // Scoring
  score: Score;
  scoringEvents: ScoringEvent[];

  // Actions
  setStatus: (status: GameStatus) => void;
  setScenario: (scenario: PlayerScenario) => void;
  startGame: (scenario: PlayerScenario, sessionToken: string, readyMade?: boolean) => void;
  endGame: (endedByLimit?: boolean) => void;
  setScoreSent: () => void;
  resetGame: () => void;
  /** Brings back the game this tab saved. False when there is no game to play. */
  hydrateGame: () => boolean;

  addMessage: (message: ChatMessage) => void;
  updateLastAssistantMessage: (content: string) => void;
  setLastAssistantFeedback: (feedback: TurnFeedback) => void;
  /** Flags (or clears) the last assistant reply and the user turn before it. */
  setLastTurnFailed: (failed: boolean) => void;
  recordReplyFailure: (kind: ReplyFailureKind) => void;
  setRetryMessage: (content: string | null) => void;
  setStreaming: (streaming: boolean) => void;

  setPhase: (phase: InvestigationPhase) => void;
  setCheckedDashboard: (checked: boolean) => void;

  addTerminalEntry: (entry: TerminalEntry) => void;
  stopWatch: (id: string, at: number) => void;
  setExecuting: (executing: boolean) => void;

  addScoringEvent: (event: ScoringEvent) => void;
  recalculateScore: () => void;
}

const initialScore: Score = {
  efficiency: 0,
  safety: 0,
  documentation: 0,
  accuracy: 0,
  total: 0,
};

/** Entries whose watch (only `id`'s, when given) was still running at `at`, stopped then. */
function stopWatches(entries: TerminalEntry[], at: number, id?: string): TerminalEntry[] {
  return entries.map((entry) =>
    entry.watch &&
    entry.watch.stoppedAt === undefined &&
    (id === undefined || entry.id === id) &&
    at < entry.timestamp + entry.watch.durationMs
      ? { ...entry, watch: { ...entry.watch, stoppedAt: at } }
      : entry,
  );
}

export const useGameStore = create<GameState>((set, get) => ({
  nickname: null,
  hydrateNickname: () => {
    const raw = loadNickname();
    if (!raw) return;
    const normalized = normalizeNickname(raw);
    if (normalized) set({ nickname: normalized });
  },
  setNickname: (name: string) => {
    const normalized = normalizeNickname(name);
    try {
      if (!normalized) {
        globalThis.localStorage?.removeItem(NICKNAME_KEY);
      } else {
        globalThis.localStorage?.setItem(NICKNAME_KEY, normalized);
      }
    } catch { /* SSR / restricted storage */ }
    set({ nickname: normalized });
  },
  viewer: null,
  accessPolicy: getViewerAccessPolicy(null),
  setViewer: (viewer) =>
    set({
      nickname: viewer.githubLogin,
      viewer,
      accessPolicy: getViewerAccessPolicy(viewer),
    }),
  clearViewer: () => {
    const storedNickname = loadNickname();
    set({
      nickname: storedNickname ? normalizeNickname(storedNickname) : null,
      viewer: null,
      accessPolicy: getViewerAccessPolicy(null),
    });
  },
  authConfigured: false,
  setAuthConfigured: (authConfigured) => set({ authConfigured }),

  status: "idle",
  selectedPlatform: DEFAULT_PLATFORM_ID,
  scenario: null,
  sessionToken: null,
  readyMade: false,
  startTime: null,
  endTime: null,
  endedByLimit: false,
  scoreSent: false,
  setSelectedPlatform: (platform) => {
    try {
      globalThis.localStorage?.setItem(PLATFORM_KEY, platform);
    } catch {
      // Ignore restricted storage environments.
    }
    set({ selectedPlatform: platform });
  },
  hydrateSelectedPlatform: () => {
    try {
      const raw = globalThis.localStorage?.getItem(PLATFORM_KEY);
      if (isPlatformId(raw)) {
        set({ selectedPlatform: raw });
      }
    } catch {
      // Ignore restricted storage environments.
    }
  },

  messages: [],
  retryMessage: null,
  failedReplies: 0,
  lastReplyFailure: null,
  isStreaming: false,

  currentPhase: "reading",
  phaseHistory: [],
  checkedDashboard: false,

  terminalEntries: [],
  commandCount: 0,
  isExecuting: false,
  lastCommandTime: null,

  score: { ...initialScore },
  scoringEvents: [],

  setStatus: (status) => set({ status }),
  setScenario: (scenario) => set({ scenario }),

  startGame: (scenario, sessionToken, readyMade = false) => {
    rememberScenarioTitle(scenario.title);
    set({
      status: "playing",
      selectedPlatform: scenario.platform,
      scenario,
      sessionToken,
      readyMade,
      startTime: Date.now(),
      endTime: null,
      endedByLimit: false,
      scoreSent: false,
      messages: [],
      retryMessage: null,
      failedReplies: 0,
      lastReplyFailure: null,
      currentPhase: "reading",
      phaseHistory: ["reading"],
      checkedDashboard: false,
      terminalEntries: [],
      commandCount: 0,
      isExecuting: false,

      score: { ...initialScore },
      scoringEvents: [],
      isStreaming: false,
    });
  },

  endGame: (endedByLimit = false) =>
    set({
      status: "completed",
      endTime: Date.now(),
      endedByLimit,
    }),

  setScoreSent: () => set({ scoreSent: true }),

  resetGame: () =>
    set({
      status: "idle",
      scenario: null,
      sessionToken: null,
      readyMade: false,
      startTime: null,
      endTime: null,
      endedByLimit: false,
      scoreSent: false,
      messages: [],
      retryMessage: null,
      failedReplies: 0,
      lastReplyFailure: null,
      currentPhase: "reading",
      phaseHistory: [],
      checkedDashboard: false,
      terminalEntries: [],
      commandCount: 0,
      isExecuting: false,

      score: { ...initialScore },
      scoringEvents: [],
      isStreaming: false,
    }),

  hydrateGame: () => {
    if (get().status !== "idle") return true;
    const saved = loadSavedGame();
    if (!saved) return false;
    set(saved);
    if (replyWasCut(saved.messages)) {
      get().updateLastAssistantMessage(REPLY_CUT_OFF_MESSAGE);
      get().setLastTurnFailed(true);
    }
    return true;
  },

  addMessage: (message) =>
    set((state) => ({ messages: [...state.messages, message] })),

  updateLastAssistantMessage: (content) =>
    set((state) => {
      const messages = [...state.messages];
      const lastIdx = messages.length - 1;
      if (lastIdx >= 0 && messages[lastIdx].role === "assistant") {
        // Dated when it arrives: a retry fills the same message later.
        messages[lastIdx] = { ...messages[lastIdx], content, timestamp: Date.now() };
      }
      return { messages };
    }),

  setLastAssistantFeedback: (feedback) =>
    set((state) => {
      const messages = [...state.messages];
      const lastIdx = messages.length - 1;
      if (lastIdx >= 0 && messages[lastIdx].role === "assistant") {
        messages[lastIdx] = { ...messages[lastIdx], feedback };
      }
      return { messages };
    }),

  setLastTurnFailed: (failed) =>
    set((state) => {
      const messages = [...state.messages];
      const lastIdx = messages.length - 1;
      if (lastIdx < 0 || messages[lastIdx].role !== "assistant") return { messages };
      messages[lastIdx] = { ...messages[lastIdx], failed };
      if (messages[lastIdx - 1]?.role === "user") {
        messages[lastIdx - 1] = { ...messages[lastIdx - 1], failed };
      }
      return { messages };
    }),

  recordReplyFailure: (kind) =>
    set((state) => ({ failedReplies: state.failedReplies + 1, lastReplyFailure: kind })),

  setRetryMessage: (retryMessage) => set({ retryMessage }),

  setStreaming: (isStreaming) => set({ isStreaming }),

  setPhase: (phase) =>
    set((state) => ({
      currentPhase: phase,
      phaseHistory: state.phaseHistory.includes(phase)
        ? state.phaseHistory
        : [...state.phaseHistory, phase],
    })),

  setCheckedDashboard: (checked) => set({ checkedDashboard: checked }),

  // The terminal runs one command at a time: a new one ends a running watch, as Ctrl-C would.
  addTerminalEntry: (entry) =>
    set((state) => ({
      terminalEntries: [...stopWatches(state.terminalEntries, entry.timestamp), entry],
      // A refused command never ran, so it is not counted.
      commandCount: state.commandCount + (entry.mode === "refused" ? 0 : 1),
    })),

  stopWatch: (id, at) =>
    set((state) => ({
      terminalEntries: stopWatches(state.terminalEntries, at, id),
    })),

  setExecuting: (isExecuting) => set({ isExecuting }),

  // Only events the server will accept are kept, and none past the
  // submission bound, so the score shown here is the score the leaderboard
  // recomputes from the submitted list. A game that has ended scores nothing more.
  addScoringEvent: (event) =>
    set((state) => {
      if (state.status === "completed" || state.scoringEvents.length >= MAX_SCORING_EVENTS) return state;
      const normalized = normalizeScoringEvent(event);
      if (!normalized) return state;
      return { scoringEvents: [...state.scoringEvents, normalized] };
    }),

  recalculateScore: () =>
    set((state) => ({ score: computeScore(state.scoringEvents) })),
}));

// Saved between requests only: half a reply is never kept, nor points from a
// request that did not finish. A store that never had a game must not clear the
// saved one, since the home page sets other fields before it calls hydrateGame.
useGameStore.subscribe((state, previous) => {
  if (!state.scenario) {
    if (previous.scenario) clearSavedGame();
    return;
  }
  if (state.scoreSent) clearSavedGame();
  else if (!state.isStreaming && !state.isExecuting) saveGame(state);
});
