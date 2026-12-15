import type { Difficulty } from "../../../../shared/types/game";
import type { LeaderboardEntry, HallOfFameEntry, TrafficSource } from "../../../../shared/types/leaderboard";
import type { GameplayAnalytics, GameplayLifecycleState } from "../../../../shared/types/gameplay";
import type { PlatformId, StoredPlatformId } from "../../../../shared/types/platform";
import type { GithubViewer } from "../../../../shared/auth/viewer";

export type SessionIdentityKind = "github" | "anonymous";
export type { TrafficSource } from "../../../../shared/types/leaderboard";

export interface GameSession {
  token: string;
  platform: PlatformId;
  difficulty: Difficulty;
  scenarioId: string | null;
  scenarioTitle: string;
  scenarioPayload: string | null;
  startTime: number;
  used: boolean;
  trafficSource: TrafficSource;
  identityKind: SessionIdentityKind;
  githubUserId: string | null;
  githubLogin: string | null;
  anonymousClaimKey: string | null;
  persistentScoreEligible: boolean;
  /** Provider-backed chat and command turns reserved so far. */
  aiTurns: number;
  /** Epoch ms of the last chat or command request; drives the idle timeout. */
  lastActivityAt: number;
}

export interface SessionReadOptions {
  /**
   * Ignore the idle timeout (the hard TTL still applies). Only for score
   * submission, which already requires completion telemetry recorded while
   * the session was live: a player who ended the game and then left the
   * score screen open must still be able to submit.
   */
  includeIdle?: boolean;
}

export type AiTurnReservation = "reserved" | "capped" | "not-live";

export interface CreateGameSessionInput {
  platform: PlatformId;
  difficulty: Difficulty;
  scenarioId?: string | null;
  scenarioTitle: string;
  scenarioPayload?: string | null;
  trafficSource?: TrafficSource;
  identityKind: SessionIdentityKind;
  githubUserId?: string | null;
  githubLogin?: string | null;
  anonymousClaimKey?: string | null;
  persistentScoreEligible: boolean;
}

export interface PlayerRecord {
  githubUserId: string;
  githubLogin: string;
  displayName: string;
  avatarUrl: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface AnonymousTrialClaim {
  claimKey: string;
  createdAt: number;
  expiresAt: number;
}

export interface GameplayRecord {
  id?: string;
  sessionToken?: string;
  platform?: StoredPlatformId;
  trafficSource?: TrafficSource;
  nickname?: string;
  difficulty?: Difficulty;
  scenarioTitle?: string;
  lifecycleState?: GameplayLifecycleState;
  commandCount?: number;
  commandsExecuted?: string[];
  scoringEvents?: unknown[];
  chatMessageCount?: number;
  aiPromptTokens?: number;
  aiCompletionTokens?: number;
  durationMs?: number;
  scoreTotal?: number;
  grade?: string;
  completed?: boolean;
  metadata?: Record<string, unknown>;
  createdAt?: Date;
}

export interface ISessionStore {
  create(input: CreateGameSessionInput): Promise<string>;
  create(difficulty: Difficulty, scenarioTitle: string): Promise<string>;
  create(difficulty: Difficulty, scenarioTitle: string, trafficSource: TrafficSource): Promise<string>;
  /**
   * A session younger than the hard TTL and, unless `includeIdle`, active
   * within the idle timeout; expired sessions read as absent. Consumed
   * sessions are returned with `used: true`.
   */
  get(token: string, options?: SessionReadOptions): Promise<GameSession | null>;
  validateAndConsume(token: string, options?: SessionReadOptions): Promise<GameSession | null>;
  /**
   * Atomically count one more AI turn and refresh the idle clock, but only
   * while the session is live and below `cap`. Nothing is written for a
   * capped or non-live session, so a refusal never needs handing back.
   */
  reserveAiTurn(token: string, cap: number): Promise<AiTurnReservation>;
  /** Hand back a turn that reached no provider. Never drops below zero. */
  releaseAiTurn(token: string): Promise<void>;
  /** Refresh the idle clock without counting a turn. */
  touch(token: string): Promise<void>;
}

export interface LeaderboardFilters {
  difficulty?: Difficulty;
  platform?: StoredPlatformId;
}

export interface ILeaderboardStore {
  getLeaderboard(filters?: LeaderboardFilters): Promise<LeaderboardEntry[]>;
  getHallOfFame(platform: StoredPlatformId): Promise<HallOfFameEntry[]>;
  addEntry(entry: LeaderboardEntry): Promise<LeaderboardEntry>;
}

export interface GameplayAnalyticsFilters {
  platform?: StoredPlatformId;
}

export interface IMetricsStore {
  recordGameplay(data: GameplayRecord): Promise<void>;
  hasLifecycleEvent(
    sessionToken: string,
    lifecycleState: GameplayLifecycleState,
  ): Promise<boolean>;
  getLatestBySessionToken(sessionToken: string): Promise<GameplayRecord | null>;
  getLatestCompletedBySessionToken(sessionToken: string): Promise<GameplayRecord | null>;
  getPlayerHistory(nickname: string): Promise<GameplayRecord[]>;
  getGameplayAnalytics(filters?: GameplayAnalyticsFilters): Promise<GameplayAnalytics>;
}

export interface IPlayerStore {
  upsertGithubViewer(viewer: GithubViewer): Promise<PlayerRecord>;
  getByGithubUserId(githubUserId: string): Promise<PlayerRecord | null>;
}

export interface IAnonymousTrialStore {
  hasActiveClaim(claimKey: string, now?: number): Promise<boolean>;
  createOrRefreshClaim(claim: AnonymousTrialClaim): Promise<void>;
  reserveClaimKeys(claimKeys: string[], claim: AnonymousTrialClaim): Promise<boolean>;
  releaseClaimKeys(claimKeys: string[]): Promise<void>;
}

/**
 * The site-wide maintenance banner. Written by `scripts/maintenance` around a
 * rollout and read by `GET /api/status`.
 */
export interface MaintenanceWindow {
  /**
   * Epoch ms at which the banner stops showing whether or not anyone switched
   * it off, so a deploy that dies halfway cannot leave it up.
   */
  untilMs: number;
  message: string | null;
}

export interface IMaintenanceStore {
  /** The stored window, expired or not; `null` when none is set. */
  get(): Promise<MaintenanceWindow | null>;
  set(window: MaintenanceWindow): Promise<void>;
  clear(): Promise<void>;
}
