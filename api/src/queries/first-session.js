'use strict';

// Lecturas del apartado "Nuevos". Solo fs_*; de la telemetria normal se lee la
// ultima vez visto (installs) y las aperturas posteriores (sessions).

const db = require('../db');

const PERIODS = [7, 30, 90];
const IDLE_DAYS = [15, 30, 60];
const STATUSES = ['all', 'returned', 'observing', ...IDLE_DAYS.map(String)];
const OBSERVING_DAYS = IDLE_DAYS[0];
const DAY_MS = 24 * 3600 * 1000;

// Nombres de evento que envia la app, en orden de recorrido.
const FUNNEL = [
  ['app.first_open', 'Abrió la app'],
  ['account.completed', 'Entró con cuenta'],
  ['onboarding.shown', 'Vio la bienvenida'],
  ['channel.submitted', 'Envió un canal'],
  ['connect.attempt', 'Intentó conectar'],
  ['connect.success', 'Conectó'],
  ['chat.first_message', 'Recibió un mensaje'],
  ['tts.first_spoken', 'Sonó la voz'],
];

// Lista cerrada: cualquier valor raro de la URL cae al valor por defecto.
function parseFilters(query = {}) {
  const days = Number(query.days);
  return {
    days: PERIODS.includes(days) ? days : 90,
    status: STATUSES.includes(query.status) ? query.status : 'all',
    never: query.never === '1',
  };
}

const hasStep = (row, name) => row.steps[name] !== undefined;
const neverTried = (row) => !hasStep(row, 'connect.success') && !hasStep(row, 'tts.first_spoken');
const idleDays = (row, now) => Math.floor((now - new Date(row.last_seen_at).getTime()) / DAY_MS);

function matches(row, { status, never }, now) {
  if (never && !neverTried(row)) return false;
  if (status === 'all') return true;
  if (status === 'returned') return Boolean(row.returned_at);
  if (row.returned_at) return false;
  if (status === 'observing') return idleDays(row, now) < OBSERVING_DAYS;
  return idleDays(row, now) >= Number(status);
}

// ponytail: se filtra y agrega en memoria; son las instalaciones nuevas de 90
// dias como mucho. Pasarlo a SQL si algun dia son decenas de miles.
async function cohort(filters, now = Date.now()) {
  const { rows } = await db.pool.query(
    `SELECT f.*, COALESCE(i.last_seen_at, f.created_at) AS last_seen_at, i.country,
            EXISTS (SELECT 1 FROM sessions s WHERE s.machine_id = f.machine_id
                      AND s.started_at >= f.created_at + INTERVAL '24 hours') AS came_back
       FROM fs_installs f LEFT JOIN installs i ON i.machine_id = f.machine_id
      WHERE f.created_at >= NOW() - make_interval(days => $1::int)
      ORDER BY f.created_at DESC`,
    [filters.days]
  );
  return rows.filter((row) => matches(row, filters, now))
    .map((row) => ({ ...row, idle_days: idleDays(row, now), never_tried: neverTried(row) }));
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function funnel(rows) {
  const steps = FUNNEL.map(([name, label]) => {
    const times = rows.filter((r) => hasStep(r, name)).map((r) => Number(r.steps[name]));
    return { label, installs: times.length, median_ms: median(times) };
  });
  return [...steps, { label: 'Volvió otro día', installs: rows.filter((r) => r.came_back).length, median_ms: null }];
}

// Donde se quedaron: ultima vista y ultimo evento de quienes no han vuelto.
function lastSteps(rows) {
  const counts = new Map();
  for (const row of rows.filter((r) => !r.came_back)) {
    const key = JSON.stringify([row.last_screen, row.last_event]);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([key, installs]) => {
    const [screen, event] = JSON.parse(key);
    return { screen, event, installs };
  });
}

// El detalle de quien volvio ya esta borrado: esto cuenta a los que no.
async function failures(machineIds) {
  const { rows } = await db.pool.query(
    `SELECT name, props->>'platform' AS platform, props->>'reason' AS reason, app_version,
            COUNT(DISTINCT machine_id)::int AS installs, COUNT(*)::int AS times
       FROM fs_events
      WHERE machine_id = ANY($1) AND name IN ('connect.failed', 'tts.failed')
      GROUP BY 1, 2, 3, 4
      ORDER BY installs DESC, times DESC
      LIMIT 30`,
    [machineIds]
  );
  return rows;
}

async function events(machineIds) {
  const { rows } = await db.pool.query(
    'SELECT * FROM fs_events WHERE machine_id = ANY($1) ORDER BY machine_id, ms_since_install, seq',
    [machineIds]
  );
  return rows;
}

const TABLE_LIMIT = 200;

async function overview(filters) {
  const rows = await cohort(filters);
  return {
    total: rows.length,
    never_tried: rows.filter((r) => r.never_tried).length,
    came_back: rows.filter((r) => r.came_back).length,
    funnel: funnel(rows),
    last_steps: lastSteps(rows),
    failures: await failures(rows.map((r) => r.machine_id)),
    installs: rows.slice(0, TABLE_LIMIT),
  };
}

module.exports = { parseFilters, cohort, events, overview };
