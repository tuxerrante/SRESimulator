-- Site maintenance banner: at most one row (id is pinned to 1). Written by
-- dist/backend/src/scripts/maintenance.js around a rollout and read by
-- GET /api/status. until_ms is an expiry, so a deploy that dies before
-- switching the banner off still stops showing it.
--
-- Additive and idempotent: one new table, nothing existing is touched.
CREATE TABLE IF NOT EXISTS maintenance_window (
  id          SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  until_ms    BIGINT NOT NULL,
  message     VARCHAR(200),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
