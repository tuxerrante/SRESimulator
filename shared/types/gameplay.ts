import type { Difficulty } from "./game";
import type { TrafficSource } from "./leaderboard";
import type { PlatformId, StoredPlatformId } from "./platform";
import {
  encodedBytes,
  truncateToEncodedBytes,
  type TelemetryFieldError,
} from "./scoring";

export type GameplayLifecycleState = "started" | "completed" | "abandoned";

/** Commands one gameplay event may carry. */
export const MAX_TELEMETRY_COMMANDS = 50;

/**
 * Bytes per command as it travels (UTF-8 after JSON escaping). 50 of these
 * take about 8 KB, so with a full scoring list (about 52 KB) and metadata
 * (at most 2 KB) a completion stays near 62 KB, under the 64 KiB body limit
 * and the browser's `sendBeacon`/`keepalive` budget.
 */
export const MAX_TELEMETRY_COMMAND_BYTES = 160;

/**
 * The commands a client sends: the last `MAX_TELEMETRY_COMMANDS` of the
 * game, trimmed, each shortened to `MAX_TELEMETRY_COMMAND_BYTES`.
 */
export function boundTelemetryCommands(commands: readonly string[]): string[] {
  return commands
    .map((command) => command.trim())
    .filter(Boolean)
    .slice(-MAX_TELEMETRY_COMMANDS)
    .map((command) => truncateToEncodedBytes(command, MAX_TELEMETRY_COMMAND_BYTES));
}

export type TelemetryCommandsValidation =
  | { ok: true; commands: string[] }
  | { ok: false; error: TelemetryFieldError };

/** Strict ingest check: the server rejects what fails it instead of cutting it. */
export function validateTelemetryCommands(value: unknown): TelemetryCommandsValidation {
  if (!Array.isArray(value)) {
    return {
      ok: false,
      error: { path: "commandsExecuted", code: "invalid", message: "commandsExecuted must be an array" },
    };
  }
  if (value.length > MAX_TELEMETRY_COMMANDS) {
    return {
      ok: false,
      error: {
        path: "commandsExecuted",
        code: "too_many",
        message: `commandsExecuted must have at most ${MAX_TELEMETRY_COMMANDS} entries`,
      },
    };
  }
  const commands: string[] = [];
  for (const [index, command] of value.entries()) {
    if (typeof command !== "string" || encodedBytes(command) > MAX_TELEMETRY_COMMAND_BYTES) {
      return {
        ok: false,
        error: {
          path: `commandsExecuted[${index}]`,
          code: "invalid",
          message: `command must be a string of at most ${MAX_TELEMETRY_COMMAND_BYTES} bytes`,
        },
      };
    }
    const trimmed = command.trim();
    if (trimmed) commands.push(trimmed);
  }
  return { ok: true, commands };
}

export interface GameplayTelemetryEvent {
  sessionToken: string;
  platform: PlatformId;
  lifecycleState: GameplayLifecycleState;
  trafficSource?: TrafficSource;
  nickname?: string;
  difficulty?: Difficulty;
  scenarioTitle?: string;
  commandCount?: number;
  commandsExecuted?: string[];
  scoringEvents?: unknown[];
  chatMessageCount?: number;
  durationMs?: number;
  metadata?: Record<string, unknown>;
}

export interface GameplayAnalyticsSummary {
  totalSessions: number;
  completedSessions: number;
  abandonedSessions: number;
  inProgressSessions: number;
  completionRate: number;
  abandonmentRate: number;
  avgCompletionDurationMs: number | null;
  avgCompletionCommandCount: number | null;
  avgCompletionChatMessageCount: number | null;
  avgCompletionScoreTotal: number | null;
}

export interface GameplayDifficultyAnalytics {
  difficulty: Difficulty;
  totalSessions: number;
  completedSessions: number;
  abandonedSessions: number;
  inProgressSessions: number;
  completionRate: number;
}

export interface GameplayPlatformAnalytics {
  platform: StoredPlatformId;
  totalSessions: number;
  completedSessions: number;
  abandonedSessions: number;
  inProgressSessions: number;
  completionRate: number;
}

export interface GameplayScenarioAnalytics {
  scenarioTitle: string;
  platform?: StoredPlatformId;
  difficulty?: Difficulty;
  totalSessions: number;
  completedSessions: number;
  abandonedSessions: number;
  inProgressSessions: number;
  completionRate: number;
}

export interface RecentGameplaySession {
  platform?: StoredPlatformId;
  lifecycleState: GameplayLifecycleState;
  nickname?: string;
  difficulty?: Difficulty;
  scenarioTitle?: string;
  commandCount?: number;
  chatMessageCount?: number;
  durationMs?: number;
  scoreTotal?: number;
  grade?: string;
  createdAt: string;
}

export interface GameplayAnalytics {
  summary: GameplayAnalyticsSummary;
  byPlatform: GameplayPlatformAnalytics[];
  byDifficulty: GameplayDifficultyAnalytics[];
  byScenario: GameplayScenarioAnalytics[];
  recentSessions: RecentGameplaySession[];
}
