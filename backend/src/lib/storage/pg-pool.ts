import { logLine, infraErrorFields } from "../log-line";
import type { Pool, PoolConfig, QueryResultRow } from "pg";

/**
 * Neon's free plan allows 0.5 GB and autosuspends compute after 5 minutes of
 * idleness, which cannot be disabled. Everything here is shaped by that:
 * a small pool, a connect timeout long enough to absorb a cold start, and a
 * one-shot retry — for reads only — of the connection the suspend killed
 * underneath us.
 */
const DEFAULT_MAX_CLIENTS = 5;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 15_000;

/** Postgres SQLSTATE for "terminating connection due to administrator command". */
const ADMIN_SHUTDOWN = "57P01";
/** SQLSTATE for "terminating connection due to crash of another server process". */
const CRASH_SHUTDOWN = "57P02";

const RETRYABLE_SQLSTATES = new Set([ADMIN_SHUTDOWN, CRASH_SHUTDOWN]);
const RETRYABLE_SYSCALL_CODES = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT"]);

function readPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

/**
 * pg 8 verifies the certificate and hostname for all of these modes, but warns
 * that pg 9 will not. Naming that behavior keeps it. Only this process rewrites
 * the URL: the backup reads the same Secret, and pg_dump needs a CA file for
 * verify-full.
 */
function pinSslMode(databaseUrl: string): string {
  if (/[?&]uselibpqcompat=true(?=&|$)/.test(databaseUrl)) return databaseUrl;
  return databaseUrl.replace(/([?&]sslmode=)(?:prefer|require|verify-ca)(?=&|$)/g, "$1verify-full");
}

export function buildPgPoolConfig(databaseUrl: string): PoolConfig {
  const statementTimeoutMs = readPositiveInt(
    "PG_STATEMENT_TIMEOUT_MS",
    DEFAULT_STATEMENT_TIMEOUT_MS,
  );

  return {
    connectionString: pinSslMode(databaseUrl),
    // Enforced by the client, not sent as a `statement_timeout` startup
    // option: Neon's pooled endpoint is PgBouncer, which refuses the
    // connection with "unsupported startup parameter in options", and a
    // runtime SET would leak to whichever client PgBouncer serves next. A
    // timed-out query errors its pool client, which pg-pool then discards
    // instead of reusing. A server-side cap, which also cancels the
    // statement, is a role default: ALTER ROLE ... SET statement_timeout.
    query_timeout: statementTimeoutMs,
    max: readPositiveInt("PG_POOL_MAX", DEFAULT_MAX_CLIENTS),
    idleTimeoutMillis: readPositiveInt("PG_POOL_IDLE_TIMEOUT_MS", DEFAULT_IDLE_TIMEOUT_MS),
    connectionTimeoutMillis: readPositiveInt(
      "PG_POOL_CONNECT_TIMEOUT_MS",
      DEFAULT_CONNECT_TIMEOUT_MS,
    ),
    keepAlive: true,
  };
}

/**
 * Attach the idle-client error handler.
 *
 * This is not optional. `pg` re-emits errors from idle pooled clients on the
 * Pool itself, and an `error` event with no listener is an unhandled exception
 * that takes the Node process down. Neon drops idle server connections whenever
 * compute suspends, so without this the backend crashes after five idle
 * minutes — the single most likely production incident on this path.
 */
export function attachPoolErrorHandler(pool: Pool): void {
  pool.on("error", (error) => {
    logLine("error", "[storage] idle Postgres client error (pool will reconnect)", infraErrorFields(error));
  });
}

/**
 * pg reports a socket the server or proxy closed mid-query as a bare Error with
 * no code (pg/lib/client.js), which is exactly what a Neon suspend produces.
 */
const CONNECTION_TERMINATED_MESSAGE = "Connection terminated unexpectedly";

function isRetryableConnectionError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }

  const code = (error as { code?: unknown }).code;
  if (typeof code !== "string") {
    return (error as { message?: unknown }).message === CONNECTION_TERMINATED_MESSAGE;
  }

  return RETRYABLE_SQLSTATES.has(code) || RETRYABLE_SYSCALL_CODES.has(code);
}

/**
 * Whether a checked-out client can still carry a ROLLBACK. After a client-side
 * query timeout the statement is still running on that connection, so a
 * ROLLBACK queues behind it and then waits out its own timeout; after a dropped
 * socket it cannot be sent at all. Either way the right move is to release the
 * client with the error, which destroys it -- and closing the connection
 * aborts the transaction on the server, through PgBouncer too.
 */
export function isClientUnusable(error: unknown): boolean {
  return (
    isRetryableConnectionError(error) ||
    (error instanceof Error && error.message === "Query read timeout")
  );
}

const NUL = "\u0000";
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Last-line guard for text Postgres cannot store: text columns reject NUL
 * (22021) and jsonb rejects an escaped lone surrogate (22P02), where MSSQL
 * stores both. Input validation is where such values should be refused, with
 * an error the caller can see; this guard only stops one that slipped through
 * from turning into a 500, and it logs every time it has to act so the gap in
 * validation is visible. NUL is dropped and a lone surrogate becomes U+FFFD,
 * the character Node writes for it anyway when encoding UTF-8.
 */
export function toPgText(value: string): string {
  return value.split(NUL).join("").replace(LONE_SURROGATE, "\uFFFD");
}

function reportRewrite(where: string): void {
  console.warn(
    `[storage] rewrote text Postgres cannot store (${where}); ` +
      "input validation should have rejected it",
  );
}

function toPgJsonValue(value: unknown, state: { rewritten: boolean }): unknown {
  if (typeof value === "string") {
    const clean = toPgText(value);
    if (clean !== value) state.rewritten = true;
    return clean;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toPgJsonValue(item, state));
  }
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      const cleanKey = toPgText(key);
      if (cleanKey !== key) state.rewritten = true;
      // Two keys that differ only by stripped characters: the first wins,
      // and the drop is part of the logged rewrite.
      if (Object.prototype.hasOwnProperty.call(out, cleanKey)) {
        state.rewritten = true;
        continue;
      }
      out[cleanKey] = toPgJsonValue(inner, state);
    }
    return out;
  }
  return value;
}

/** JSON for a jsonb column, with every key and string value made storable. */
export function toPgJson(value: unknown): string {
  const state = { rewritten: false };
  const json = JSON.stringify(toPgJsonValue(value, state));
  if (state.rewritten) reportRewrite("jsonb value");
  return json;
}

function toPgValues(values: unknown[] | undefined): unknown[] | undefined {
  let rewritten = false;
  const out = values?.map((value) => {
    if (typeof value !== "string") return value;
    const clean = toPgText(value);
    if (clean !== value) rewritten = true;
    return clean;
  });
  if (rewritten) reportRewrite("query parameter");
  return out;
}

export interface PgQueryResult<R extends QueryResultRow> {
  rows: R[];
  rowCount: number | null;
}

export interface PgQueryable {
  query<R extends QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<PgQueryResult<R>>;
}

/**
 * Run a query without any automatic retry.
 *
 * This is the default because a dropped connection does not tell the client
 * whether the server committed. Replaying a write that already landed either
 * duplicates it or turns it into a unique-violation the caller never provoked,
 * and the pool reconnects for the next request anyway — so a write that races a
 * Neon suspend surfaces one honest error rather than a silent double effect.
 *
 * Reads go through {@link pgReadQuery}, which is where the retry lives.
 */
export async function pgQuery<R extends QueryResultRow>(
  pool: PgQueryable,
  text: string,
  values?: unknown[],
): Promise<PgQueryResult<R>> {
  return pool.query<R>(text, toPgValues(values));
}

/**
 * A statement that reaches the database only to read it. `WITH` is allowed
 * because the analytics query is a CTE chain, but a data-modifying CTE
 * (`WITH ... AS (INSERT ...)`) is still a write and is caught by the second
 * test rather than by the leading keyword.
 *
 * Word boundaries keep the column names this schema actually uses — and
 * `created_at`, `updated_at`, `is_deleted` — from reading as write keywords,
 * because each continues into another word character.
 *
 * Leading whitespace and comments are skipped by a linear scan rather than a
 * regex: a repeated comment-or-whitespace group backtracks exponentially on a
 * long run of adjacent block comments that never closes. An unterminated
 * comment consumes the rest of the text, so it is never read-only.
 */
const READ_KEYWORD = /^(select|with)\b/i;
const WRITE_KEYWORD =
  /\b(insert|update|delete|merge|truncate|create|drop|alter|grant|revoke|call)\b/i;

function skipLeadingTrivia(text: string): number {
  let i = 0;
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text.startsWith("--", i)) {
      const end = text.indexOf("\n", i + 2);
      if (end === -1) return text.length;
      i = end + 1;
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) return text.length;
      i = end + 2;
    } else {
      return i;
    }
  }
}

export function isReadOnlyStatement(text: string): boolean {
  return READ_KEYWORD.test(text.slice(skipLeadingTrivia(text))) && !WRITE_KEYWORD.test(text);
}

/**
 * Run a read, retrying once if the connection was torn down underneath us.
 *
 * Neon drops idle server connections whenever compute suspends, so the first
 * query after five idle minutes routinely fails on a connection that was alive
 * when it was checked out. Replaying a read is free: it cannot have committed
 * anything, so the worst case is the same rows a moment later.
 *
 * The statement is checked rather than trusted. Routing a write through here is
 * exactly the mistake this split exists to prevent, and it would otherwise be
 * invisible until a suspend happened to land mid-write in production.
 */
export async function pgReadQuery<R extends QueryResultRow>(
  pool: PgQueryable,
  text: string,
  values?: unknown[],
): Promise<PgQueryResult<R>> {
  if (!isReadOnlyStatement(text)) {
    throw new Error(
      "pgReadQuery refuses a statement that is not read-only; use pgQuery, " +
        "which does not retry, so a committed write cannot be replayed.",
    );
  }

  try {
    return await pool.query<R>(text, toPgValues(values));
  } catch (error) {
    if (!isRetryableConnectionError(error)) {
      throw error;
    }
    console.warn("[storage] retrying Postgres read after a dropped connection");
    return pool.query<R>(text, toPgValues(values));
  }
}
