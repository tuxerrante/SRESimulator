-- Platform `openshift` (self-managed OpenShift Container Platform) replaces
-- ARO Classic for new sessions. Rows already saved with 'aro-classic' stay as
-- they are and render read-only under a legacy label, so the CHECK keeps
-- accepting that value; only the allowed set and the column default change.
--
-- 001_init.sql declared the constraints inline, so their names are generated.
-- Every CHECK on the platform column is dropped by lookup, not by a guessed
-- name, and replaced with one named constraint per table.
DO $$
DECLARE
  target RECORD;
BEGIN
  FOR target IN
    SELECT c.conrelid::regclass AS table_name, c.conname
    FROM pg_constraint c
    WHERE c.contype = 'c'
      AND c.conrelid IN (
        'sessions'::regclass,
        'leaderboard_entries'::regclass,
        'gameplay_metrics'::regclass
      )
      AND pg_get_constraintdef(c.oid) LIKE '%platform%'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', target.table_name, target.conname);
  END LOOP;
END $$;

ALTER TABLE sessions ADD CONSTRAINT sessions_platform_check
  CHECK (platform IN ('openshift', 'aro-hcp', 'aks', 'aro-classic'));
ALTER TABLE sessions ALTER COLUMN platform SET DEFAULT 'openshift';

ALTER TABLE leaderboard_entries ADD CONSTRAINT leaderboard_entries_platform_check
  CHECK (platform IN ('openshift', 'aro-hcp', 'aks', 'aro-classic'));
ALTER TABLE leaderboard_entries ALTER COLUMN platform SET DEFAULT 'openshift';

ALTER TABLE gameplay_metrics ADD CONSTRAINT gameplay_metrics_platform_check
  CHECK (platform IN ('openshift', 'aro-hcp', 'aks', 'aro-classic'));
ALTER TABLE gameplay_metrics ALTER COLUMN platform SET DEFAULT 'openshift';
