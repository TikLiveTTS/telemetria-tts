'use strict';

// Telemetria de primera sesion (primeras 24 h de una instalacion nueva).
// Escribe solo en fs_*; de installs/sessions unicamente LEE.

const { pool } = require('./db');
const config = require('./config');
const { str, UUID_RE, ID_RE } = require('./middleware/validate');

const EVENT_NAME_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/;
const MAX_NAME = 40;
const MAX_PROPS_CHARS = 2000;
const RETENTION_DAYS = 90;
// Una maquina que la telemetria normal conoce desde antes no es nueva.
const NEW_INSTALL_WINDOW_DAYS = 2;
const RETURN_OPENINGS = 3;

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function toCount(value, max = Number.MAX_SAFE_INTEGER) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : 0;
}

function parseEvent(raw) {
  if (!isObject(raw) || !UUID_RE.test(raw.event_id)) return null;
  const name = str(raw.name, MAX_NAME + 1);
  if (!name || name.length > MAX_NAME || !EVENT_NAME_RE.test(name)) return null;

  const ts = new Date(raw.ts);
  const props = isObject(raw.props) && JSON.stringify(raw.props).length <= MAX_PROPS_CHARS ? raw.props : {};
  return {
    event_id: raw.event_id,
    name,
    props,
    seq: toCount(raw.seq, 1e9),
    ts: Number.isNaN(ts.getTime()) ? new Date() : ts,
    ms_since_install: toCount(raw.ms_since_install),
    ms_since_session: toCount(raw.ms_since_session_start),
  };
}

// Devuelve el batch normalizado o null si no es aprovechable.
function parseFirstSessionBatch(body, maxEvents = config.maxEventsPerBatch) {
  if (!isObject(body)) return null;
  const machine_id = str(body.machine_id, 128);
  const session_id = str(body.session_id, 64);
  if (!machine_id || !ID_RE.test(machine_id) || !session_id || !UUID_RE.test(session_id)) return null;
  if (!Array.isArray(body.events) || body.events.length > maxEvents) return null;

  const events = body.events.map(parseEvent).filter(Boolean);
  if (!events.length) return null;

  const os = isObject(body.os) ? body.os : {};
  return {
    machine_id,
    session_id,
    session_number: toCount(body.session_number, 1000) || 1,
    app_version: str(body.app_version, 32),
    first_installed_version: str(body.first_installed_version, 32),
    os_release: str(os.release, 64),
    locale: str(os.locale, 16),
    events,
  };
}

async function isExistingUser(client, machineId) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM installs
      WHERE machine_id = $1 AND first_seen_at < NOW() - make_interval(days => $2::int)`,
    [machineId, NEW_INSTALL_WINDOW_DAYS]
  );
  return rowCount > 0;
}

// Fila de la instalacion, o null si no debe registrarse (no es nueva).
async function findOrCreateInstall(client, batch) {
  const select = () => client.query('SELECT returned_at FROM fs_installs WHERE machine_id = $1', [batch.machine_id]);
  const known = await select();
  if (known.rows.length) return known.rows[0];
  if (await isExistingUser(client, batch.machine_id)) return null;

  await client.query(
    `INSERT INTO fs_installs (machine_id, first_installed_version, os_release, locale)
     VALUES ($1, $2, $3, $4) ON CONFLICT (machine_id) DO NOTHING`,
    [batch.machine_id, batch.first_installed_version || batch.app_version, batch.os_release, batch.locale]
  );
  return (await select()).rows[0];
}

async function insertEvent(client, batch, event) {
  const { rowCount } = await client.query(
    `INSERT INTO fs_events
       (event_id, machine_id, session_id, session_number, seq, name, props, app_version,
        ts, ms_since_install, ms_since_session)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (event_id) DO NOTHING`,
    [
      event.event_id, batch.machine_id, batch.session_id, batch.session_number, event.seq,
      event.name, JSON.stringify(event.props), batch.app_version,
      event.ts, event.ms_since_install, event.ms_since_session,
    ]
  );
  return rowCount > 0;
}

const isError = (name) => name.endsWith('.failed') || name.startsWith('error.') || name.endsWith('_error');

// El latido cuenta como paso, pero no como "ultima cosa que paso".
async function updateSummary(client, machineId, event) {
  await client.query(
    // jsonb_build_object primero: lo ya guardado gana y queda la primera vez.
    `UPDATE fs_installs SET steps = jsonb_build_object($2::text, $3::bigint) || steps
      WHERE machine_id = $1`,
    [machineId, event.name, event.ms_since_install]
  );
  if (event.name === 'session.heartbeat') return;

  await client.query(
    `UPDATE fs_installs
        SET last_event = $2, last_event_ms = $3, last_screen = COALESCE($4, last_screen)
      WHERE machine_id = $1 AND last_event_ms <= $3`,
    [machineId, event.name, event.ms_since_install, str(event.props.screen, 40)]
  );
  if (!isError(event.name)) return;
  await client.query('UPDATE fs_installs SET last_error = $2 WHERE machine_id = $1', [
    machineId, JSON.stringify({ name: event.name, ...event.props }),
  ]);
}

// true = guardado; false = la instalacion no admite mas datos (no es nueva o ya volvio).
async function storeBatch(batch) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const install = await findOrCreateInstall(client, batch);
    const accepted = Boolean(install) && !install.returned_at;
    for (const event of accepted ? batch.events : []) {
      if (await insertEvent(client, batch, event)) await updateSummary(client, batch.machine_id, event);
    }
    await client.query('COMMIT');
    return accepted;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// POST /api/first-session. A diferencia de /api/ingest responde despues de
// guardar: el cliente solo borra su cola cuando el dato ya esta en la base.
async function firstSessionHandler(req, res, next) {
  const batch = parseFirstSessionBatch(req.body);
  if (!batch) return res.status(400).json({ error: 'batch invalido' });
  try {
    res.json({ ok: true, accept: await storeBatch(batch) });
  } catch (err) {
    next(err);
  }
}

// "Volvio" = 3 aperturas o mas, alguna pasadas las primeras 24 h (reabrir porque
// algo falla no cuenta). Se borra su detalle; la fila resumen queda.
async function markReturned() {
  const { rowCount } = await pool.query(
    `UPDATE fs_installs f SET returned_at = NOW()
      WHERE f.returned_at IS NULL
        AND (SELECT COUNT(*) >= $1 AND MAX(s.started_at) >= f.created_at + INTERVAL '24 hours'
               FROM sessions s WHERE s.machine_id = f.machine_id)`,
    [RETURN_OPENINGS]
  );
  await pool.query(
    `DELETE FROM fs_events e USING fs_installs f
      WHERE e.machine_id = f.machine_id AND f.returned_at IS NOT NULL`
  );
  return rowCount;
}

// Borrado definitivo: resumen y eventos (por cascada).
async function purgeExpired() {
  const { rowCount } = await pool.query(
    'DELETE FROM fs_installs WHERE created_at < NOW() - make_interval(days => $1::int)',
    [RETENTION_DAYS]
  );
  return rowCount;
}

module.exports = { firstSessionHandler, parseFirstSessionBatch, storeBatch, markReturned, purgeExpired };
