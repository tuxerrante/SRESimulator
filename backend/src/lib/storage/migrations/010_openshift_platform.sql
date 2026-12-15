-- Platform `openshift` replaces ARO Classic for new sessions; rows saved with
-- 'aro-classic' stay and render read-only under a legacy label. See
-- ../migrations-pg/004_openshift_platform.sql.
IF EXISTS (SELECT * FROM sys.check_constraints WHERE name = 'ck_sessions_platform')
  ALTER TABLE sessions DROP CONSTRAINT ck_sessions_platform;
IF EXISTS (SELECT * FROM sys.default_constraints WHERE name = 'df_sessions_platform')
  ALTER TABLE sessions DROP CONSTRAINT df_sessions_platform;
ALTER TABLE sessions ADD CONSTRAINT ck_sessions_platform
  CHECK (platform IN ('openshift', 'aro-hcp', 'aks', 'aro-classic'));
ALTER TABLE sessions ADD CONSTRAINT df_sessions_platform
  DEFAULT 'openshift' FOR platform;

IF EXISTS (SELECT * FROM sys.check_constraints WHERE name = 'ck_gameplay_metrics_platform')
  ALTER TABLE gameplay_metrics DROP CONSTRAINT ck_gameplay_metrics_platform;
IF EXISTS (SELECT * FROM sys.default_constraints WHERE name = 'df_gameplay_metrics_platform')
  ALTER TABLE gameplay_metrics DROP CONSTRAINT df_gameplay_metrics_platform;
ALTER TABLE gameplay_metrics ADD CONSTRAINT ck_gameplay_metrics_platform
  CHECK (platform IN ('openshift', 'aro-hcp', 'aks', 'aro-classic'));
ALTER TABLE gameplay_metrics ADD CONSTRAINT df_gameplay_metrics_platform
  DEFAULT 'openshift' FOR platform;

IF EXISTS (SELECT * FROM sys.check_constraints WHERE name = 'ck_leaderboard_entries_platform')
  ALTER TABLE leaderboard_entries DROP CONSTRAINT ck_leaderboard_entries_platform;
IF EXISTS (SELECT * FROM sys.default_constraints WHERE name = 'df_leaderboard_entries_platform')
  ALTER TABLE leaderboard_entries DROP CONSTRAINT df_leaderboard_entries_platform;
ALTER TABLE leaderboard_entries ADD CONSTRAINT ck_leaderboard_entries_platform
  CHECK (platform IN ('openshift', 'aro-hcp', 'aks', 'aro-classic'));
ALTER TABLE leaderboard_entries ADD CONSTRAINT df_leaderboard_entries_platform
  DEFAULT 'openshift' FOR platform;
