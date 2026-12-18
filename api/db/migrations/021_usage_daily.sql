-- Uso por dia e instalacion: permite contar usuarios unicos de cualquier
-- periodo sin recorrer events. Se rellena con la misma funcion del rollup.
CREATE TABLE IF NOT EXISTS usage_daily (
  day         DATE   NOT NULL,
  connector   TEXT   NOT NULL,
  name        TEXT   NOT NULL,
  machine_id  TEXT   NOT NULL,
  app_version TEXT   NOT NULL DEFAULT '',
  uses        BIGINT NOT NULL,
  PRIMARY KEY (day, connector, name, machine_id, app_version)
);

-- Activacion y fichas buscan por instalacion; sin esto recorren el conector entero.
CREATE INDEX IF NOT EXISTS idx_events_machine_conn ON events (machine_id, connector, name, ts);

CREATE OR REPLACE FUNCTION rebuild_feature_daily(days_back INTEGER, tz TEXT)
RETURNS INTEGER AS $$
DECLARE
  touched INTEGER;
  since TIMESTAMPTZ := (((NOW() AT TIME ZONE tz)::date - days_back)::timestamp) AT TIME ZONE tz;
BEGIN
  WITH per_install AS (
    SELECT (e.ts AT TIME ZONE tz)::date AS day, e.connector, e.name, e.machine_id,
           COALESCE(e.app_version, '') AS app_version,
           SUM(CASE WHEN jsonb_typeof(e.props->'count') = 'number'
                    THEN LEAST(GREATEST((e.props->>'count')::numeric, 0), 100000)
                    ELSE 1 END)::bigint AS uses
      FROM events e
     WHERE e.ts >= since
     GROUP BY 1, 2, 3, 4, 5
  ), saved AS (
    INSERT INTO usage_daily (day, connector, name, machine_id, app_version, uses)
    SELECT day, connector, name, machine_id, app_version, uses FROM per_install
    ON CONFLICT (day, connector, name, machine_id, app_version) DO UPDATE SET uses = EXCLUDED.uses
  )
  INSERT INTO feature_daily (day, connector, name, users, count)
  SELECT day, connector, name, COUNT(DISTINCT machine_id)::int, SUM(uses)::bigint
    FROM per_install
   GROUP BY 1, 2, 3
  ON CONFLICT (day, connector, name) DO UPDATE
    SET users = EXCLUDED.users,
        count = EXCLUDED.count;

  GET DIAGNOSTICS touched = ROW_COUNT;
  RETURN touched;
END;
$$ LANGUAGE plpgsql;
