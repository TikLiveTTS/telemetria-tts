'use strict';

// Inteligencia de producto. Todo se cuenta sobre DIAS COMPLETOS (sin hoy), y el
// periodo anterior es el tramo de igual longitud inmediatamente antes.

const { query } = require('../db');
const config = require('../config');

// [clave, etiqueta, eventos que cuentan como uso, eventos de error]
const FEATURES = [
  ['tts', 'TTS', ['tts.spoken'], ['tts.empty_response', 'tts.backoff_active']],
  ['overlays', 'Overlays', ['overlays.opened'], []],
  ['music', 'Música', ['music.request'], []],
  ['soundboard', 'Soundboard', ['feature.soundboard'], []],
  ['moderation', 'Moderación', ['moderation.message_filtered', 'moderation.word_blocked', 'moderation.rust_blocked'], ['moderation.rust_error']],
  ['alerts', 'Alertas', ['feature.alerts'], []],
  ['goals', 'Metas', ['feature.goals'], []],
  ['rankings', 'Rankings', ['feature.rankings'], []],
  ['winter', 'Winter Season', ['feature.winter'], []],
];

const TTS_LATENCY_MS = [100, 250, 500, 1000, 2000, 4000, 8000];
const PLATFORMS = ['tiktok', 'twitch', 'youtube', 'kick'];
const UPDATE_STAGES = ['check', 'available', 'download_started', 'downloaded', 'install_started',
  'installed', 'first_run_ok', 'failed', 'error', 'cancelled', 'rolled_back'];

// Los agregados estan cortados en la zona del servidor. $1 = dias, $2 = zona.
const TODAY = '(NOW() AT TIME ZONE $2)::date';
const RAW_WINDOW = `ts >= ((${TODAY} - $1::int)::timestamp AT TIME ZONE $2)
  AND ts < (${TODAY}::timestamp AT TIME ZONE $2)`;

async function adoption(days) {
  const rows = FEATURES.flatMap(([key, , uses, errors]) => [
    ...uses.map((event) => [key, ...event.split('.'), false]),
    ...errors.map((event) => [key, ...event.split('.'), true]),
  ]);
  const mapping = [0, 1, 2, 3].map((column) => rows.map((row) => row[column]));
  const params = [days, config.tzDisplay];

  const [{ rows: [totals] }, { rows: features }, { rows: [multistream] }] = await Promise.all([
    query(
      `SELECT COUNT(DISTINCT machine_id) FILTER (WHERE day >= ${TODAY} - $1::int)::int AS active,
              COUNT(DISTINCT machine_id) FILTER (WHERE day < ${TODAY} - $1::int)::int AS prev_active,
              COALESCE((SELECT MIN(day) FROM usage_daily) <= ${TODAY} - 2 * $1::int, FALSE) AS prev_complete
         FROM usage_daily WHERE day >= ${TODAY} - 2 * $1::int AND day < ${TODAY}`,
      params
    ),
    query(
      `WITH f AS (
         SELECT * FROM unnest($3::text[], $4::text[], $5::text[], $6::boolean[]) AS t(feature, connector, name, is_error)
       ), per AS (
         SELECT f.feature, u.machine_id, u.day >= ${TODAY} - $1::int AS is_current,
                COUNT(DISTINCT u.day) FILTER (WHERE NOT f.is_error) AS days,
                COALESCE(SUM(u.uses) FILTER (WHERE NOT f.is_error), 0) AS uses,
                COALESCE(SUM(u.uses) FILTER (WHERE f.is_error), 0) AS errors
           FROM usage_daily u JOIN f USING (connector, name)
          WHERE u.day >= ${TODAY} - 2 * $1::int AND u.day < ${TODAY}
          GROUP BY 1, 2, 3
       ), seen AS (
         SELECT DISTINCT f.feature FROM f
          WHERE EXISTS (SELECT 1 FROM usage_daily u WHERE u.connector = f.connector AND u.name = f.name)
       )
       SELECT seen.feature,
              COUNT(*) FILTER (WHERE is_current AND days > 0)::int AS users,
              COUNT(*) FILTER (WHERE NOT is_current AND days > 0)::int AS prev_users,
              COUNT(*) FILTER (WHERE is_current AND days > 1)::int AS recurrent,
              ROUND(AVG(days) FILTER (WHERE is_current AND days > 0), 1)::float AS avg_days,
              COALESCE(SUM(uses) FILTER (WHERE is_current), 0)::float AS uses,
              COALESCE(SUM(errors) FILTER (WHERE is_current), 0)::float AS errors
         FROM seen LEFT JOIN per USING (feature)
        GROUP BY seen.feature`,
      [...params, ...mapping]
    ),
    query(
      `SELECT COUNT(DISTINCT machine_id)::int AS users, COUNT(*)::int AS sessions
         FROM (SELECT machine_id, platforms_used, started_at AS ts FROM sessions) s
        WHERE cardinality(platforms_used) > 1 AND ${RAW_WINDOW}`,
      params
    ),
  ]);

  const byKey = new Map(features.map(({ feature, ...data }) => [feature, data]));
  return {
    ...totals,
    multistream,
    // null = nunca se ha recibido ese evento: no es lo mismo que cero usuarios.
    features: FEATURES.map(([key, label]) => ({ key, label, data: byKey.get(key) || null })),
  };
}

// Percentil aproximado: el limite del tramo donde cae; null si supera el ultimo.
function bucketPercentile(sizes, limits, p) {
  const total = sizes.reduce((a, b) => a + b, 0);
  let seen = 0;
  const index = sizes.findIndex((size) => (seen += size) >= total * p);
  return limits[index] ?? null;
}

async function tts(days) {
  const params = [days, config.tzDisplay];
  const window = `day >= ${TODAY} - $1::int AND day < ${TODAY} AND connector = 'tts'`;
  const [{ rows: metrics }, { rows: versions }, { rows: latency }, { rows: [queue] }, { rows: failures }] = await Promise.all([
    query(`SELECT name, SUM(uses)::float AS total, COUNT(DISTINCT machine_id)::int AS installs
             FROM usage_daily WHERE ${window} AND name <> 'window' GROUP BY 1 ORDER BY 2 DESC`, params),
    query(`SELECT app_version, COUNT(DISTINCT machine_id)::int AS installs,
                  COALESCE(SUM(uses) FILTER (WHERE name = 'spoken'), 0)::float AS spoken,
                  COALESCE(SUM(uses) FILTER (WHERE name = 'queue_overflow'), 0)::float AS overflow,
                  COALESCE(SUM(uses) FILTER (WHERE name IN ('empty_response', 'backoff_active')), 0)::float AS errors
             FROM usage_daily WHERE ${window} GROUP BY 1 ORDER BY spoken DESC LIMIT 15`, params),
    query(`SELECT h.i::int AS bucket,
                  SUM(CASE WHEN jsonb_typeof(h.v) = 'number' THEN (h.v #>> '{}')::numeric ELSE 0 END)::float AS n
             FROM events, jsonb_array_elements(CASE WHEN jsonb_typeof(props->'latency_hist') = 'array'
                    THEN props->'latency_hist' ELSE '[]'::jsonb END) WITH ORDINALITY AS h(v, i)
            WHERE connector = 'tts' AND name = 'window' AND ${RAW_WINDOW}
            GROUP BY 1`, params),
    query(`SELECT MAX(CASE WHEN jsonb_typeof(props->'queue_depth_max') = 'number'
                           THEN (props->>'queue_depth_max')::numeric END)::float AS depth
             FROM events WHERE connector = 'tts' AND name = 'window' AND ${RAW_WINDOW}`, params),
    query(`SELECT f.cause, SUM((f.n #>> '{}')::numeric)::float AS total, COUNT(DISTINCT machine_id)::int AS installs
             FROM events, jsonb_each(CASE WHEN jsonb_typeof(props->'failed') = 'object'
                    THEN props->'failed' ELSE '{}'::jsonb END) AS f(cause, n)
            WHERE connector = 'tts' AND name = 'window' AND ${RAW_WINDOW}
              AND f.cause IN ('timeout', 'network', 'http', 'other') AND jsonb_typeof(f.n) = 'number'
            GROUP BY 1 ORDER BY 2 DESC`, params),
  ]);

  const total = (name) => metrics.find((m) => m.name === name)?.total || 0;
  const attempted = total('spoken') + total('queue_overflow');
  const sizes = Array.from({ length: TTS_LATENCY_MS.length + 1 }, (_, i) => latency.find((r) => r.bucket === i + 1)?.n || 0);
  return {
    metrics,
    versions,
    saturation_pct: attempted ? Math.round((1000 * total('queue_overflow')) / attempted) / 10 : null,
    latency_ms: latency.length
      ? Object.fromEntries([50, 95, 99].map((p) => [`p${p}`, bucketPercentile(sizes, TTS_LATENCY_MS, p / 100)]))
      : null,
    queue_depth_max: queue.depth,
    failures,
  };
}

async function platforms(days) {
  const params = [days, config.tzDisplay, PLATFORMS];
  const where = `connector = 'platforms' AND props->>'platform' = ANY($3::text[]) AND ${RAW_WINDOW}`;
  const [{ rows }, { rows: causes }] = await Promise.all([
    query(`SELECT props->>'platform' AS platform, name, COUNT(*)::int AS events,
                  COUNT(DISTINCT machine_id)::int AS installs,
                  COUNT(*) FILTER (WHERE props ? 'attempt_id')::int AS with_attempt,
                  COUNT(*) FILTER (WHERE props->>'intentional' = 'false')::int AS unexpected,
                  percentile_cont(0.5) WITHIN GROUP (ORDER BY
                    CASE WHEN jsonb_typeof(props->'ms') = 'number' THEN (props->>'ms')::numeric END) AS median_ms
             FROM events WHERE ${where} GROUP BY 1, 2`, params),
    query(`SELECT props->>'platform' AS platform, LEFT(props->>'cause', 40) AS cause, COUNT(*)::int AS events
             FROM events WHERE name = 'failed' AND ${where} GROUP BY 1, 2 ORDER BY events DESC LIMIT 20`, params),
  ]);

  return {
    causes,
    rows: PLATFORMS.map((platform) => {
      const of = (name) => rows.find((r) => r.platform === platform && r.name === name);
      const attempts = of('attempt')?.events ?? null;
      const whenInstrumented = (value) => (attempts === null ? null : value);
      return {
        platform,
        installs: of('connected')?.installs || 0,
        connected: of('connected')?.events || 0,
        disconnected: of('disconnected')?.events || 0,
        attempts,
        // Sin intentos instrumentados no hay tasa de exito que calcular.
        success_pct: attempts ? Math.round((100 * (of('connected')?.with_attempt || 0)) / attempts) : null,
        failed: whenInstrumented(of('failed')?.events || 0),
        unexpected: whenInstrumented(of('disconnected')?.unexpected || 0),
        median_connect_ms: of('connected')?.median_ms ?? null,
      };
    }),
  };
}

async function updates(days) {
  const params = [days, config.tzDisplay];
  const [{ rows }, { rows: causes }, { rows: targets }] = await Promise.all([
    query(`SELECT name, COUNT(*)::int AS events, COUNT(DISTINCT machine_id)::int AS installs,
                  COUNT(DISTINCT props->>'attempt_id')::int AS attempts
             FROM events WHERE connector = 'updates' AND ${RAW_WINDOW} GROUP BY 1`, params),
    query(`SELECT LEFT(COALESCE(props->>'cause', 'sin clasificar'), 40) AS cause, COUNT(*)::int AS events
             FROM events WHERE connector = 'updates' AND name IN ('failed', 'error') AND ${RAW_WINDOW}
            GROUP BY 1 ORDER BY 2 DESC LIMIT 10`, params),
    // Exito = intentos que llegan a first_run_ok sobre los que empezaron a descargar.
    query(`SELECT LEFT(props->>'to_version', 32) AS to_version, LEFT(props->>'channel', 10) AS channel,
                  COUNT(DISTINCT props->>'attempt_id') FILTER (WHERE name = 'download_started')::int AS started,
                  COUNT(DISTINCT props->>'attempt_id') FILTER (WHERE name = 'first_run_ok')::int AS succeeded,
                  COUNT(DISTINCT props->>'attempt_id') FILTER (WHERE name = 'failed')::int AS failed
             FROM events
            WHERE connector = 'updates' AND props ? 'attempt_id' AND props ? 'to_version' AND ${RAW_WINDOW}
            GROUP BY 1, 2 ORDER BY started DESC LIMIT 15`, params),
  ]);
  return {
    causes,
    targets,
    stages: UPDATE_STAGES.map((name) => rows.find((r) => r.name === name) || { name, events: 0, installs: 0, attempts: 0 }),
  };
}

async function overview(days) {
  const [a, t, p, u] = await Promise.all([adoption(days), tts(days), platforms(days), updates(days)]);
  return { adoption: a, tts: t, platforms: p, updates: u };
}

module.exports = { overview, adoption, tts, platforms, updates };
