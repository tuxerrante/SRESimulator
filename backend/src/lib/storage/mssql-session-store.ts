import { logLine, infraErrorFields } from "../log-line";
import type sql from "mssql";
import type { Difficulty } from "../../../../shared/types/game";
import {
  DEFAULT_PLATFORM_ID,
  isPlatformId,
  type StoredPlatformId,
} from "../../../../shared/types/platform";
import { getSessionIdleTimeoutMs, SESSION_TTL_MS } from "../session-limits";
import type {
  AiTurnReservation,
  CreateGameSessionInput,
  ISessionStore,
  GameSession,
  SessionReadOptions,
  TrafficSource,
} from "./types";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The liveness predicate shared by every write to a live session: not
 * consumed, inside the hard TTL, and active within the idle timeout.
 */
const LIVE_SESSION_WHERE = `
  token = @token
  AND used = 0
  AND start_time > @ttlCutoff
  AND last_activity_at > @idleCutoff
`;

/**
 * A request carrying the liveness cutoffs. With `includeIdle` the idle cutoff
 * is one no real activity timestamp can fall below, so only the hard TTL
 * applies.
 */
function liveRequest(
  pool: sql.ConnectionPool,
  token: string,
  now: number,
  options: SessionReadOptions = {},
): sql.Request {
  return pool.request()
    .input("token", token)
    .input("ttlCutoff", now - SESSION_TTL_MS)
    .input("idleCutoff", options.includeIdle ? -1 : now - getSessionIdleTimeoutMs());
}

export class MssqlSessionStore implements ISessionStore {
  constructor(private pool: sql.ConnectionPool) {}

  async create(input: CreateGameSessionInput): Promise<string>;
  async create(difficulty: Difficulty, scenarioTitle: string): Promise<string>;
  async create(difficulty: Difficulty, scenarioTitle: string, trafficSource: TrafficSource): Promise<string>;
  async create(
    difficultyOrInput: Difficulty | CreateGameSessionInput,
    scenarioTitle?: string,
    trafficSource: TrafficSource = "player",
  ): Promise<string> {
    const token = crypto.randomUUID();
    const startTime = Date.now();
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

    await this.pool.request()
      .input("token", token)
      .input("platform", input.platform)
      .input("difficulty", input.difficulty)
      .input("scenarioId", input.scenarioId ?? null)
      .input("scenarioTitle", input.scenarioTitle)
      .input("scenarioPayload", input.scenarioPayload ?? null)
      .input("startTime", startTime)
      .input("trafficSource", input.trafficSource ?? "player")
      .input("identityKind", input.identityKind)
      .input("githubUserId", input.githubUserId ?? null)
      .input("githubLogin", input.githubLogin ?? null)
      .input("anonymousClaimKey", input.anonymousClaimKey ?? null)
      .input("persistentScoreEligible", input.persistentScoreEligible ? 1 : 0)
      .input("lastActivityAt", startTime)
      .query(`
        INSERT INTO sessions (
          token,
          platform,
          difficulty,
          scenario_id,
          scenario_title,
          scenario_payload,
          start_time,
          traffic_source,
          identity_kind,
          github_user_id,
          github_login,
          anonymous_claim_key,
          persistent_score_eligible,
          last_activity_at
        )
        VALUES (
          @token,
          @platform,
          @difficulty,
          @scenarioId,
          @scenarioTitle,
          @scenarioPayload,
          @startTime,
          @trafficSource,
          @identityKind,
          @githubUserId,
          @githubLogin,
          @anonymousClaimKey,
          @persistentScoreEligible,
          @lastActivityAt
        )
      `);

    this.cleanupStale().catch((err) => {
      logLine("error", "[session] failed to cleanup stale sessions", infraErrorFields(err));
    });

    return token;
  }

  async get(token: string, options?: SessionReadOptions): Promise<GameSession | null> {
    if (!UUID_RE.test(token)) return null;

    const result = await liveRequest(this.pool, token, Date.now(), options)
      .query<{
        token: string;
        platform: StoredPlatformId;
        difficulty: Difficulty;
        scenario_id: string | null;
        scenario_title: string;
        scenario_payload: string | null;
        start_time: number;
        used: boolean;
        traffic_source: "player" | "automated";
        identity_kind: "github" | "anonymous";
        github_user_id: string | null;
        github_login: string | null;
        anonymous_claim_key: string | null;
        persistent_score_eligible: boolean;
        ai_turns: number;
        last_activity_at: number;
      }>(`
        SELECT
          token,
          platform,
          difficulty,
          scenario_id,
          scenario_title,
          scenario_payload,
          start_time,
          used,
          traffic_source,
          identity_kind,
          github_user_id,
          github_login,
          anonymous_claim_key,
          persistent_score_eligible,
          ai_turns,
          last_activity_at
        FROM sessions
        WHERE token = @token
          AND start_time > @ttlCutoff
          AND last_activity_at > @idleCutoff
      `);

    if (result.recordset.length === 0) return null;

    const row = result.recordset[0];
    // A row on a retired platform cannot be played: treat it as absent.
    const { platform } = row;
    if (!isPlatformId(platform)) return null;
    return {
      token: row.token,
      platform,
      difficulty: row.difficulty,
      scenarioId: row.scenario_id,
      scenarioTitle: row.scenario_title,
      scenarioPayload: row.scenario_payload,
      startTime: Number(row.start_time),
      used: row.used,
      trafficSource: row.traffic_source,
      identityKind: row.identity_kind,
      githubUserId: row.github_user_id,
      githubLogin: row.github_login,
      anonymousClaimKey: row.anonymous_claim_key,
      persistentScoreEligible: Boolean(row.persistent_score_eligible),
      aiTurns: Number(row.ai_turns),
      lastActivityAt: Number(row.last_activity_at),
    };
  }

  async validateAndConsume(
    token: string,
    options?: SessionReadOptions,
  ): Promise<GameSession | null> {
    if (!UUID_RE.test(token)) return null;

    const result = await liveRequest(this.pool, token, Date.now(), options)
      .query<{
        token: string;
        platform: StoredPlatformId;
        difficulty: Difficulty;
        scenario_id: string | null;
        scenario_title: string;
        scenario_payload: string | null;
        start_time: number;
        used: boolean;
        traffic_source: "player" | "automated";
        identity_kind: "github" | "anonymous";
        github_user_id: string | null;
        github_login: string | null;
        anonymous_claim_key: string | null;
        persistent_score_eligible: boolean;
        ai_turns: number;
        last_activity_at: number;
      }>(`
        UPDATE sessions
        SET used = 1
        OUTPUT
          INSERTED.token,
          INSERTED.platform,
          INSERTED.difficulty,
          INSERTED.scenario_id,
          INSERTED.scenario_title,
          INSERTED.scenario_payload,
          INSERTED.start_time,
          INSERTED.used,
          INSERTED.traffic_source,
          INSERTED.identity_kind,
          INSERTED.github_user_id,
          INSERTED.github_login,
          INSERTED.anonymous_claim_key,
          INSERTED.persistent_score_eligible,
          INSERTED.ai_turns,
          INSERTED.last_activity_at
        WHERE ${LIVE_SESSION_WHERE}
      `);

    if (result.recordset.length === 0) return null;

    const row = result.recordset[0];
    // A row on a retired platform cannot be played: treat it as absent.
    const { platform } = row;
    if (!isPlatformId(platform)) return null;
    return {
      token: row.token,
      platform,
      difficulty: row.difficulty,
      scenarioId: row.scenario_id,
      scenarioTitle: row.scenario_title,
      scenarioPayload: row.scenario_payload,
      startTime: Number(row.start_time),
      used: true,
      trafficSource: row.traffic_source,
      identityKind: row.identity_kind,
      githubUserId: row.github_user_id,
      githubLogin: row.github_login,
      anonymousClaimKey: row.anonymous_claim_key,
      persistentScoreEligible: Boolean(row.persistent_score_eligible),
      aiTurns: Number(row.ai_turns),
      lastActivityAt: Number(row.last_activity_at),
    };
  }

  async reserveAiTurn(token: string, cap: number): Promise<AiTurnReservation> {
    if (!UUID_RE.test(token)) return "not-live";

    const now = Date.now();
    // The cap is part of the predicate, so concurrent reservations at the
    // last turn serialise on the row lock and exactly one of them wins; the
    // losers write nothing and need nothing handed back.
    const reserved = await liveRequest(this.pool, token, now)
      .input("now", now)
      .input("cap", cap)
      .query(`
        UPDATE sessions
        SET ai_turns = ai_turns + 1,
            last_activity_at = @now
        WHERE ${LIVE_SESSION_WHERE}
          AND ai_turns < @cap
      `);
    if ((reserved.rowsAffected[0] ?? 0) > 0) return "reserved";

    // No row: either the cap refused it or the session is not live. Only the
    // rare refusal pays for this second read.
    const live = await liveRequest(this.pool, token, now)
      .query(`SELECT 1 AS live FROM sessions WHERE ${LIVE_SESSION_WHERE}`);
    return live.recordset.length > 0 ? "capped" : "not-live";
  }

  async releaseAiTurn(token: string): Promise<void> {
    if (!UUID_RE.test(token)) return;

    await this.pool.request()
      .input("token", token)
      .query(`
        UPDATE sessions
        SET ai_turns = ai_turns - 1
        WHERE token = @token
          AND ai_turns > 0
      `);
  }

  async touch(token: string): Promise<void> {
    if (!UUID_RE.test(token)) return;

    const now = Date.now();
    await liveRequest(this.pool, token, now)
      .input("now", now)
      .query(`
        UPDATE sessions
        SET last_activity_at = @now
        WHERE ${LIVE_SESSION_WHERE}
      `);
  }

  /**
   * Deletes by the hard TTL only. An idle session is already expired for
   * play, but its row has to survive until the TTL so a game that ended
   * before the player walked away can still have its score submitted.
   */
  private async cleanupStale(): Promise<void> {
    await this.pool.request()
      .input("cutoff", Date.now() - SESSION_TTL_MS)
      .query("DELETE FROM sessions WHERE start_time < @cutoff");
  }
}
