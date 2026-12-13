-- Per-session AI turn counter and idle-timeout clock; the T-SQL twin of
-- migrations-pg/002_session_ai_turns_and_activity.sql.
--
-- Additive and idempotent. Existing rows take the default evaluated when the
-- column is added, so sessions in flight at deploy time get a full idle window
-- rather than expiring on the spot; the 24h hard TTL on start_time still
-- applies. The application always writes last_activity_at explicitly.

IF COL_LENGTH('sessions', 'ai_turns') IS NULL
BEGIN
  ALTER TABLE sessions
  ADD ai_turns INT NOT NULL
    CONSTRAINT df_sessions_ai_turns DEFAULT 0;
END;

IF COL_LENGTH('sessions', 'last_activity_at') IS NULL
BEGIN
  ALTER TABLE sessions
  ADD last_activity_at BIGINT NOT NULL
    CONSTRAINT df_sessions_last_activity_at
    DEFAULT DATEDIFF_BIG(MILLISECOND, '1970-01-01', SYSUTCDATETIME());
END;

IF NOT EXISTS (
  SELECT * FROM sys.indexes
  WHERE name = 'idx_sessions_last_activity_at'
    AND object_id = OBJECT_ID('sessions')
)
BEGIN
  EXEC('CREATE INDEX idx_sessions_last_activity_at ON sessions (last_activity_at)');
END;
