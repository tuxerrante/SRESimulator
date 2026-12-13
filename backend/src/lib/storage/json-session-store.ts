import type { Difficulty } from "../../../../shared/types/game";
import { DEFAULT_PLATFORM_ID } from "../../../../shared/types/platform";
import { getSessionIdleTimeoutMs, SESSION_TTL_MS } from "../session-limits";
import type {
  AiTurnReservation,
  CreateGameSessionInput,
  ISessionStore,
  GameSession,
  SessionReadOptions,
  TrafficSource,
} from "./types";

const sessions = new Map<string, GameSession>();

function isIdle(session: GameSession, now: number): boolean {
  return now - session.lastActivityAt > getSessionIdleTimeoutMs();
}

/**
 * Drops sessions past the hard TTL only: an idle session is expired for play
 * but kept until the TTL, so a game that ended before the player walked away
 * can still have its score submitted.
 */
function cleanup() {
  const now = Date.now();
  for (const [token, session] of sessions) {
    if (now - session.startTime > SESSION_TTL_MS) {
      sessions.delete(token);
    }
  }
}

function find(token: string, options: SessionReadOptions = {}): GameSession | null {
  cleanup();
  const session = sessions.get(token);
  if (!session) return null;
  if (!options.includeIdle && isIdle(session, Date.now())) return null;
  return session;
}

function getLive(token: string): GameSession | null {
  const session = find(token);
  return session && !session.used ? session : null;
}

export class JsonSessionStore implements ISessionStore {
  async create(input: CreateGameSessionInput): Promise<string>;
  async create(difficulty: Difficulty, scenarioTitle: string): Promise<string>;
  async create(difficulty: Difficulty, scenarioTitle: string, trafficSource: TrafficSource): Promise<string>;
  async create(
    difficultyOrInput: Difficulty | CreateGameSessionInput,
    scenarioTitle?: string,
    trafficSource: TrafficSource = "player",
  ): Promise<string> {
    cleanup();
    const token = crypto.randomUUID();
    const input: CreateGameSessionInput =
      typeof difficultyOrInput === "string"
        ? {
            platform: DEFAULT_PLATFORM_ID,
            difficulty: difficultyOrInput,
            scenarioTitle: scenarioTitle ?? "Unknown Scenario",
            trafficSource,
            identityKind: "anonymous",
            anonymousClaimKey: null,
            githubLogin: null,
            githubUserId: null,
            persistentScoreEligible: false,
          }
        : difficultyOrInput;
    const now = Date.now();
    sessions.set(token, {
      token,
      platform: input.platform,
      difficulty: input.difficulty,
      scenarioId: input.scenarioId ?? null,
      scenarioTitle: input.scenarioTitle,
      scenarioPayload: input.scenarioPayload ?? null,
      startTime: now,
      used: false,
      trafficSource: input.trafficSource ?? "player",
      identityKind: input.identityKind,
      githubUserId: input.githubUserId ?? null,
      githubLogin: input.githubLogin ?? null,
      anonymousClaimKey: input.anonymousClaimKey ?? null,
      persistentScoreEligible: input.persistentScoreEligible,
      aiTurns: 0,
      lastActivityAt: now,
    });
    return token;
  }

  async get(token: string, options?: SessionReadOptions): Promise<GameSession | null> {
    return find(token, options);
  }

  async validateAndConsume(
    token: string,
    options?: SessionReadOptions,
  ): Promise<GameSession | null> {
    const session = find(token, options);
    if (!session || session.used) return null;
    session.used = true;
    return session;
  }

  async reserveAiTurn(token: string, cap: number): Promise<AiTurnReservation> {
    const session = getLive(token);
    if (!session) return "not-live";
    if (session.aiTurns >= cap) return "capped";
    session.aiTurns += 1;
    session.lastActivityAt = Date.now();
    return "reserved";
  }

  async releaseAiTurn(token: string): Promise<void> {
    const session = sessions.get(token);
    if (session) session.aiTurns = Math.max(0, session.aiTurns - 1);
  }

  async touch(token: string): Promise<void> {
    const session = getLive(token);
    if (session) session.lastActivityAt = Date.now();
  }
}
