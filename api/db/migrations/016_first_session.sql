-- Primeras 24 h de cada instalacion nueva. Separado a proposito de installs,
-- sessions y events: no comparte datos con el resto del panel. Sin FK hacia
-- installs ni IP. Todo se borra a los 90 dias (src/first-session.js).

CREATE TABLE IF NOT EXISTS fs_installs (
  machine_id              TEXT PRIMARY KEY,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  first_installed_version TEXT,
  os_release              TEXT,
  locale                  TEXT,
  -- Resumen que sobrevive al borrado del detalle: nombre de evento -> ms desde
  -- la instalacion de su primera vez.
  steps                   JSONB NOT NULL DEFAULT '{}',
  last_event              TEXT,
  last_screen             TEXT,
  last_event_ms           BIGINT NOT NULL DEFAULT 0,
  last_error              JSONB,
  returned_at             TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS fs_events (
  event_id            UUID PRIMARY KEY, -- descarta los duplicados por reintento
  machine_id          TEXT NOT NULL REFERENCES fs_installs(machine_id) ON DELETE CASCADE,
  session_id          UUID NOT NULL,
  session_number      SMALLINT NOT NULL,
  seq                 INTEGER NOT NULL,
  name                TEXT NOT NULL,
  props               JSONB NOT NULL DEFAULT '{}',
  app_version         TEXT,
  ts                  TIMESTAMPTZ NOT NULL,
  ms_since_install    BIGINT NOT NULL,
  ms_since_session    BIGINT NOT NULL,
  received_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS fs_events_machine ON fs_events (machine_id, ms_since_install);
CREATE INDEX IF NOT EXISTS fs_installs_created ON fs_installs (created_at);
