-- Salud de la ingesta que sobrevive a reinicios. Solo numeros; la tabla diaria
-- guarda que instalaciones se vieron afectadas por cada problema (90 dias).
CREATE TABLE IF NOT EXISTS ingest_stats_hourly (
  hour   TIMESTAMPTZ NOT NULL,
  metric TEXT        NOT NULL,
  value  BIGINT      NOT NULL,
  PRIMARY KEY (hour, metric)
);

CREATE TABLE IF NOT EXISTS ingest_issue_daily (
  day        DATE   NOT NULL,
  reason     TEXT   NOT NULL,
  machine_id TEXT   NOT NULL,
  n          BIGINT NOT NULL,
  PRIMARY KEY (day, reason, machine_id)
);
