-- El rollup cortaba en NOW() - N dias (a mitad de un dia) y reemplazaba el total
-- de ese dia con la parte que quedaba dentro de la ventana. Ahora corta en el
-- inicio de un dia local, y un props.count que no sea numero ya no lo detiene.

-- Copia de los valores anteriores; no la usa nadie, permite comparar y volver atras.
CREATE TABLE IF NOT EXISTS feature_daily_pre017 AS TABLE feature_daily;

CREATE OR REPLACE FUNCTION rebuild_feature_daily(days_back INTEGER, tz TEXT)
RETURNS INTEGER AS $$
DECLARE
  touched INTEGER;
  since TIMESTAMPTZ := (((NOW() AT TIME ZONE tz)::date - days_back)::timestamp) AT TIME ZONE tz;
BEGIN
  WITH agg AS (
    SELECT
      (e.ts AT TIME ZONE tz)::date        AS day,
      e.connector,
      e.name,
      COUNT(DISTINCT e.machine_id)::int   AS users,
      SUM(CASE WHEN jsonb_typeof(e.props->'count') = 'number'
               THEN LEAST(GREATEST((e.props->>'count')::numeric, 0), 100000)
               ELSE 1 END)::bigint        AS count
    FROM events e
    WHERE e.ts >= since
    GROUP BY 1, 2, 3
  )
  INSERT INTO feature_daily (day, connector, name, users, count)
  SELECT day, connector, name, users, count FROM agg
  ON CONFLICT (day, connector, name) DO UPDATE
    SET users = EXCLUDED.users,
        count = EXCLUDED.count;

  GET DIAGNOSTICS touched = ROW_COUNT;
  RETURN touched;
END;
$$ LANGUAGE plpgsql;
