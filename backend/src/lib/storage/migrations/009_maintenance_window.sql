-- Site maintenance banner: at most one row (id is pinned to 1). See
-- ../migrations-pg/003_maintenance_window.sql.
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'maintenance_window')
CREATE TABLE maintenance_window (
  id          TINYINT NOT NULL
                CONSTRAINT df_maintenance_window_id DEFAULT 1
                CONSTRAINT ck_maintenance_window_singleton CHECK (id = 1)
                CONSTRAINT pk_maintenance_window PRIMARY KEY,
  until_ms    BIGINT NOT NULL,
  message     NVARCHAR(200) NULL,
  updated_at  DATETIMEOFFSET NOT NULL
                CONSTRAINT df_maintenance_window_updated_at DEFAULT SYSDATETIMEOFFSET()
);
