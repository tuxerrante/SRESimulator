import { logLine, infraErrorFields } from "../log-line";
import type { Difficulty } from "../../../../shared/types/game";
import {
  DEFAULT_PLATFORM_ID,
  isPlatformId,
  type StoredPlatformId,
} from "../../../../shared/types/platform";
import { getSessionIdleTimeoutMs, SESSION_TTL_MS } from "../session-limits";
import { pgQuery, pgReadQuery, type PgQueryable } from "./pg-pool";
import type {
  AiTurnReservation,
  CreateGameSessionInput,
  ISessionStore,
  GameSession,
  SessionReadOptions,
  TrafficSource,
} from "./types";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface SessionRow {
  token: string;
  platform: StoredPlatformId;
  difficulty: Difficulty;
  scenario_id: string | null;
  scenario_title: string;
  scenario_payload: string | null;
  start_time: string | number;
  used: boolean;
  traffic_source: "player" | "automated";
  identity_kind: "github" | "anonymous";
  github_user_id: string | null;
  github_login: string | null;
  anonymous_claim_key: string | null;
  persistent_score_eligible: boolean;
  ai_turns: number;
  last_activity_at: string | number;
}

const SESSION_COLUMNS = `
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
`;

/**
 * The liveness predicate shared by every write to a live session: not
 * consumed, inside the hard TTL, and active within the idle timeout. `$2` and
 * `$3` are the two cutoffs from `liveCutoffs`.
 */
const LIVE_SESSION_WHERE = `
  token = $1
  AND used = FALSE
  AND start_time > $2
  AND last_activity_at > $3
`;

/**
 * `[ttlCutoff, idleCutoff]`. With `includeIdle` the idle cutoff is one no
 * real activity timestamp can fall below, so only the hard TTL applies.
 */
function liveCutoffs(now: number, options: SessionReadOptions = {}): [number, number] {
  return [
    now - SESSION_TTL_MS,
    options.includeIdle ? -1 : now - getSessionIdleTimeoutMs(),
  ];
}

/** Null for a row on a retired platform: such a session cannot be played. */
function mapSessionRow(row: SessionRow): GameSession | null {
  const { platform } = row;
  if (!isPlatformId(platform)) return null;
  return {
    token: row.token,
    platform,
    difficulty: row.difficulty,
    scenarioId: row.scenario_id,
    scenarioTitle: row.scenario_title,
    scenarioPayload: row.scenario_payload,
    // BIGINT arrives as a string from `pg`; the MSSQL store needs the same
    // coercion, so the mapped shape is identical across backends.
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

export class PgSessionStore implements ISessionStore {
  constructor(private pool: PgQueryable) {}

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

    await pgQuery(this.pool, `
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
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $7)
    `, [
      token,
      input.platform,
      input.difficulty,
      input.scenarioId ?? null,
      input.scenarioTitle,
      input.scenarioPayload ?? null,
      startTime,
      input.trafficSource ?? "player",
      input.identityKind,
      input.githubUserId ?? null,
      input.githubLogin ?? null,
      input.anonymousClaimKey ?? null,
      input.persistentScoreEligible,
    ]);

    this.cleanupStale().catch((err) => {
      logLine("error", "[session] failed to cleanup stale sessions", infraErrorFields(err));
    });

    return token;
  }

  async get(token: string, options?: SessionReadOptions): Promise<GameSession | null> {
    // Postgres rejects a malformed UUID with 22P02 rather than returning no
    // rows, so the shape check has to happen before the query, exactly as on
    // MSSQL.
    if (!UUID_RE.test(token)) return null;

    const [ttlCutoff, idleCutoff] = liveCutoffs(Date.now(), options);

    // `used` is not filtered here: callers tell a consumed session from an
    // unknown one by reading the flag.
    const result = await pgReadQuery<SessionRow>(this.pool, `
      SELECT ${SESSION_COLUMNS}
      FROM sessions
      WHERE token = $1
        AND start_time > $2
        AND last_activity_at > $3
    `, [token, ttlCutoff, idleCutoff]);

    const row = result.rows[0];
    if (!row) return null;

    return mapSessionRow(row);
  }

  async validateAndConsume(
    token: string,
    options?: SessionReadOptions,
  ): Promise<GameSession | null> {
    if (!UUID_RE.test(token)) return null;

    const result = await pgQuery<SessionRow>(this.pool, `
      UPDATE sessions
      SET used = TRUE
      WHERE ${LIVE_SESSION_WHERE}
      RETURNING ${SESSION_COLUMNS}
    `, [token, ...liveCutoffs(Date.now(), options)]);

    const row = result.rows[0];
    const session = row ? mapSessionRow(row) : null;
    return session && { ...session, used: true };
  }

  async reserveAiTurn(token: string, cap: number): Promise<AiTurnReservation> {
    if (!UUID_RE.test(token)) return "not-live";

    const now = Date.now();
    const cutoffs = liveCutoffs(now);
    // The cap is part of the predicate, so concurrent reservations at the
    // last turn serialise on the row lock and exactly one of them wins;
    // the losers write nothing and need nothing handed back.
    const reserved = await pgQuery(this.pool, `
      UPDATE sessions
      SET ai_turns = ai_turns + 1,
          last_activity_at = $4
      WHERE ${LIVE_SESSION_WHERE}
        AND ai_turns < $5
    `, [token, ...cutoffs, now, cap]);
    if ((reserved.rowCount ?? 0) > 0) return "reserved";

    // No row: either the cap refused it or the session is not live. Only the
    // rare refusal pays for this second read.
    const live = await pgReadQuery(this.pool, `
      SELECT 1 FROM sessions WHERE ${LIVE_SESSION_WHERE}
    `, [token, ...cutoffs]);
    return (live.rowCount ?? 0) > 0 ? "capped" : "not-live";
  }

  async releaseAiTurn(token: string): Promise<void> {
    if (!UUID_RE.test(token)) return;

    await pgQuery(this.pool, `
      UPDATE sessions
      SET ai_turns = ai_turns - 1
      WHERE token = $1
        AND ai_turns > 0
    `, [token]);
  }

  async touch(token: string): Promise<void> {
    if (!UUID_RE.test(token)) return;

    const now = Date.now();
    await pgQuery(this.pool, `
      UPDATE sessions
      SET last_activity_at = $4
      WHERE ${LIVE_SESSION_WHERE}
    `, [token, ...liveCutoffs(now), now]);
  }

  /**
   * Deletes by the hard TTL only. An idle session is already expired for
   * play, but its row has to survive until the TTL so a game that ended
   * before the player walked away can still have its score submitted.
   */
  private async cleanupStale(): Promise<void> {
    await pgQuery(
      this.pool,
      "DELETE FROM sessions WHERE start_time < $1",
      [Date.now() - SESSION_TTL_MS],
    );
  }
}
