-- Per-session AI turn counter and idle-timeout clock.
--
-- Additive and idempotent: both columns are added only when missing, and a
-- second run is a no-op.
--
-- `last_activity_at` defaults to the time this migration runs, not to each
-- row's `start_time`. `now()` is stable within the statement, so Postgres
-- stores it once as the column's fast default and rewrites no rows. Sessions
-- already in flight at deploy time therefore get a full idle window rather
-- than expiring on the spot; the 24h hard TTL on `start_time` still applies.
-- The application always writes the column explicitly on insert.

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS ai_turns INTEGER NOT NULL DEFAULT 0;

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS last_activity_at BIGINT NOT NULL
    DEFAULT (floor(extract(epoch FROM now()) * 1000))::BIGINT;

CREATE INDEX IF NOT EXISTS idx_sessions_last_activity_at
  ON sessions (last_activity_at);
