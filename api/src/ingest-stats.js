'use strict';

// Contadores de la ingesta: se acumulan en memoria y se vuelcan cada minuto.
// ponytail: un reinicio brusco pierde como mucho el ultimo minuto.

const { pool } = require('./db');

// Limite superior en ms de cada tramo de latencia; el ultimo recoge el resto.
const LATENCY_BUCKETS = [50, 100, 250, 500, 1000, 2000, 5000];
const OVERFLOW_BUCKET = 'inf';
const FLUSH_MS = 60 * 1000;
const ISSUE_DAYS = 90;
// Cota de memoria: con mas instalaciones afectadas en un minuto, el resto no se anota.
const MAX_PENDING_ISSUES = 5000;

let counters = new Map();
let issues = new Map();

function count(metric, value = 1) {
  counters.set(metric, (counters.get(metric) || 0) + value);
}

function affected(reason, machineId) {
  const key = `${reason}\n${machineId}`;
  if (issues.has(key) || issues.size < MAX_PENDING_ISSUES) issues.set(key, (issues.get(key) || 0) + 1);
}

// Middleware de las rutas de ingesta: peticiones, codigo de respuesta y latencia.
function track(req, res, next) {
  const startedAt = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    count('requests');
    count(`status_${res.statusCode}`);
    count(`latency_le_${LATENCY_BUCKETS.find((limit) => ms <= limit) || OVERFLOW_BUCKET}`);
  });
  next();
}

async function flush() {
  if (!counters.size && !issues.size) return;
  const pendingCounters = counters;
  const pendingIssues = issues;
  counters = new Map();
  issues = new Map();
  try {
    await pool.query(
      `INSERT INTO ingest_stats_hourly (hour, metric, value)
       SELECT date_trunc('hour', NOW()), m, v FROM unnest($1::text[], $2::bigint[]) AS t(m, v)
       ON CONFLICT (hour, metric) DO UPDATE SET value = ingest_stats_hourly.value + EXCLUDED.value`,
      [[...pendingCounters.keys()], [...pendingCounters.values()]]
    );
    const keys = [...pendingIssues.keys()].map((k) => k.split('\n'));
    await pool.query(
      `INSERT INTO ingest_issue_daily (day, reason, machine_id, n)
       SELECT CURRENT_DATE, r, m, v FROM unnest($1::text[], $2::text[], $3::bigint[]) AS t(r, m, v)
       ON CONFLICT (day, reason, machine_id) DO UPDATE SET n = ingest_issue_daily.n + EXCLUDED.n`,
      [keys.map((k) => k[0]), keys.map((k) => k[1]), [...pendingIssues.values()]]
    );
  } catch (err) {
    // La medicion nunca debe afectar a la ingesta; se pierde este minuto.
    console.error('[ingest-stats] no se pudo volcar:', err.message);
  }
}

// Percentil aproximado: el limite del tramo donde cae. null = por encima del ultimo.
function percentile(totals, p) {
  const names = [...LATENCY_BUCKETS, OVERFLOW_BUCKET];
  const sizes = names.map((name) => totals[`latency_le_${name}`] || 0);
  const total = sizes.reduce((a, b) => a + b, 0);
  if (!total) return null;
  let seen = 0;
  const index = sizes.findIndex((size) => (seen += size) >= total * p);
  return index < LATENCY_BUCKETS.length ? LATENCY_BUCKETS[index] : null;
}

async function summary(hours) {
  await flush();
  const [{ rows: metrics }, { rows: reasons }] = await Promise.all([
    pool.query(
      `SELECT metric, SUM(value)::bigint AS value FROM ingest_stats_hourly
        WHERE hour > NOW() - make_interval(hours => $1::int) GROUP BY 1`, [hours]
    ),
    pool.query(
      `SELECT reason, COUNT(DISTINCT machine_id)::int AS installs, SUM(n)::int AS times
         FROM ingest_issue_daily WHERE day > CURRENT_DATE - $1::int GROUP BY 1 ORDER BY 2 DESC`,
      [Math.ceil(hours / 24)]
    ),
  ]);
  const totals = Object.fromEntries(metrics.map((r) => [r.metric, Number(r.value)]));
  return {
    hours,
    totals,
    latency_ms: { p50: percentile(totals, 0.5), p95: percentile(totals, 0.95), p99: percentile(totals, 0.99) },
    affected: reasons,
    pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
  };
}

async function purge() {
  await pool.query('DELETE FROM ingest_issue_daily WHERE day < CURRENT_DATE - $1::int', [ISSUE_DAYS]);
}

function start() {
  setInterval(flush, FLUSH_MS).unref();
}

module.exports = { count, affected, track, flush, summary, purge, start, percentile };
