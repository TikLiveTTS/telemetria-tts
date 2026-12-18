'use strict';

const crypto = require('crypto');
const { setTimeout: delay } = require('timers/promises');
const { pool } = require('./db');
const { geoFromIp, clientIp, normalizeIp, nullGeo } = require('./geo');
const connectors = require('./connectors');
const stats = require('./ingest-stats');
const { parseBatch, ID_RE } = require('./middleware/validate');
const { registerIngestSecret, recoverIngestSecret } = require('./ingest-credential');

// ponytail: se reinicia al reiniciar la API; persistirla cuando haga falta historial entre reinicios.
const ingestFailures = { batches: 0, events: 0 };
// ponytail: idem. Contadores de autenticacion de ingesta, por causa:
//  legacy_ingest_batches      aceptado con token, sin cabeceras de firma (cliente viejo)
//  auth_fallback_no_secret    firmado, el servidor no tiene secreto de ese machine_id -> token
//  auth_fallback_bad_signature firmado, la firma no coincide con el secreto guardado -> token
//  auth_rejected_stale_ts     firmado con ts fuera de ventana (401)
//  auth_rejected_replayed_nonce firma valida con nonce ya usado (401)
//  auth_rejected_bad_token    sin firma valida y sin token valido (401)
//  register_mismatch          /register con un secreto distinto al guardado (409)
const authCounters = {
  legacy_ingest_batches: 0,
  auth_fallback_no_secret: 0,
  auth_fallback_bad_signature: 0,
  auth_rejected_stale_ts: 0,
  auth_rejected_replayed_nonce: 0,
  auth_rejected_bad_token: 0,
  register_mismatch: 0,
  recover_ok: 0,
  recover_rejected: 0,
};

const GEO_WAIT_MS = 500;

class SessionOwnershipError extends Error {}

function recordIngestFailure(payload, err) {
  ingestFailures.batches += 1;
  ingestFailures.events += payload.events.length;
  stats.count('persist_failed');
  stats.count('events_not_persisted', payload.events.length);
  stats.affected('persist_failed', payload.machine_id);
  console.error('[ingest] persistence_failed', {
    error: err.message,
    machine_id: payload.machine_id,
    events_lost: payload.events.length,
  });
}

function ingestStatus() {
  return {
    ingest_failed_batches: ingestFailures.batches,
    ingest_failed_events: ingestFailures.events,
    ...authCounters,
  };
}

function recordAuthEvent(name, machineId) {
  if (!(name in authCounters)) return;
  authCounters[name] += 1;
  stats.count(name);
  if (machineId) stats.affected(name, machineId);
}

function recordLegacyIngest() {
  recordAuthEvent('legacy_ingest_batches');
}

// Identificador corto y estable que se muestra en el panel. Se genera una
// sola vez por instalacion y no vuelve a cambiar.
function newUserId() {
  return 'usr_' + crypto.randomBytes(4).toString('hex');
}

// Crea o actualiza la fila de `installs` y devuelve su estado actual.
async function upsertInstall(client, payload, geo, ip) {
  const { rows } = await client.query(
    `INSERT INTO installs
       (machine_id, user_id, account_id, app_version, os_platform, os_release, os_arch, locale,
        country, country_code, city, lat, lon, ip)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (machine_id) DO UPDATE SET
       last_seen_at = NOW(),
       -- Se actualiza cuando el batch trae una cuenta (cambio de cuenta en la
       -- misma maquina queda reflejado); si no trae ninguna (sin sesion
       -- iniciada en ese momento) se conserva la ultima conocida.
       account_id   = COALESCE(EXCLUDED.account_id, installs.account_id),
       app_version  = COALESCE(EXCLUDED.app_version, installs.app_version),
       os_platform  = COALESCE(EXCLUDED.os_platform, installs.os_platform),
       os_release   = COALESCE(EXCLUDED.os_release, installs.os_release),
       os_arch      = COALESCE(EXCLUDED.os_arch, installs.os_arch),
       locale       = COALESCE(EXCLUDED.locale, installs.locale),
       country      = COALESCE(EXCLUDED.country, installs.country),
       country_code = COALESCE(EXCLUDED.country_code, installs.country_code),
       city         = COALESCE(EXCLUDED.city, installs.city),
       lat          = COALESCE(EXCLUDED.lat, installs.lat),
       lon          = COALESCE(EXCLUDED.lon, installs.lon),
       ip           = COALESCE(EXCLUDED.ip, installs.ip)
     RETURNING machine_id, user_id, account_id, first_seen_at`,
    [
      payload.machine_id, newUserId(), payload.account_id, payload.app_version,
      payload.os.platform, payload.os.release, payload.os.arch, payload.os.locale,
      geo.country, geo.country_code, geo.city, geo.lat, geo.lon, ip,
    ]
  );
  return rows[0];
}

// Garantiza que exista la fila de `sessions` ANTES de procesar ningun evento.
// Si se dejara en manos del evento `startup`, un batch reenviado desde la cola
// en disco cuyo startup se perdio dejaria caer todos los demas eventos por la
// clave foranea.
async function ensureSession(client, payload, geo, ip) {
  // Una firma valida de una maquina no la autoriza a escribir en sesiones ajenas.
  const { rows: owner } = await client.query(
    'SELECT machine_id FROM sessions WHERE session_id = $1',
    [payload.session_id]
  );
  if (owner.length && owner[0].machine_id !== payload.machine_id) {
    throw new SessionOwnershipError('session_id pertenece a otra maquina');
  }

  // "Primera vez" = no hay ninguna OTRA sesion de esta maquina.
  const { rows: prev } = await client.query(
    'SELECT 1 FROM sessions WHERE machine_id = $1 AND session_id <> $2 LIMIT 1',
    [payload.machine_id, payload.session_id]
  );

  // DO NOTHING (no DO UPDATE): rowCount de este INSERT es la señal que usa
  // total_sessions mas abajo para saber si la fila es nueva. ensureSession
  // corre en CADA batch, no solo en el primero -- un DO UPDATE haria que
  // rowCount fuera 1 siempre e inflara ese contador en cada heartbeat.
  const { rowCount } = await client.query(
    `INSERT INTO sessions
       (session_id, machine_id, account_id, app_version, os_release,
        country, country_code, city, lat, lon, ip,
        platforms_used, started_at, last_heartbeat_at, first_seen)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'{}',$12,$12,$13)
     ON CONFLICT (session_id) DO NOTHING`,
    [
      payload.session_id, payload.machine_id, payload.account_id, payload.app_version, payload.os.release,
      geo.country, geo.country_code, geo.city, geo.lat, geo.lon, ip,
      payload.events[0].ts, prev.length === 0,
    ]
  );

  // El login puede pasar DESPUES del primer batch de la sesion (la fila ya
  // existia sin cuenta, por el DO NOTHING de arriba): completarla con la
  // primera cuenta que llegue. Solo corre cuando el batch trae account_id
  // (la inmensa mayoria no), y el WHERE evita pisar un valor ya conocido.
  if (payload.account_id) {
    await client.query(
      'UPDATE sessions SET account_id = $2 WHERE session_id = $1 AND account_id IS NULL',
      [payload.session_id, payload.account_id]
    );
  }

  // total_sessions se incrementa al crear la sesion, no en el evento startup:
  // asi un startup duplicado no infla el contador.
  if (rowCount > 0) {
    await client.query(
      'UPDATE installs SET total_sessions = total_sessions + 1 WHERE machine_id = $1',
      [payload.machine_id]
    );
  }
}

async function fillSessionGeo(client, sessionId, geo) {
  if (geo.lat === null) return;

  await client.query(
    `UPDATE sessions
       SET country = $2, country_code = $3, city = $4, lat = $5, lon = $6
     WHERE session_id = $1 AND lat IS NULL`,
    [sessionId, geo.country, geo.country_code, geo.city, geo.lat, geo.lon]
  );
}

// Los latidos solo refrescan la sesion: guardarlos como filas era la mayor parte
// del crecimiento de `events` y no aportaba nada.
const isStored = (event) => !(event.connector === 'app' && (event.name === 'live' || event.name === 'heartbeat'));

// Devuelve el id de la fila, o null si ese event_id ya se habia procesado.
async function insertEvent(client, payload, event) {
  const { rows } = await client.query(
    `INSERT INTO events (session_id, machine_id, connector, name, props, app_version, ts, event_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (machine_id, event_id) WHERE event_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [
      payload.session_id, payload.machine_id, event.connector, event.name,
      JSON.stringify(event.props), payload.app_version, event.ts, event.event_id,
    ]
  );
  return rows.length ? rows[0].id : null;
}

// La fila se inserta antes de los efectos: si el event_id ya estaba, el
// conector no vuelve a sumar minutos ni sesiones.
async function applyEvent(ctx, payload, event) {
  const connector = connectors.get(event.connector);
  if (!connector) return; // conector desconocido: se descarta en silencio

  let rowId;
  if (isStored(event)) {
    rowId = await insertEvent(ctx.client, payload, event);
    if (rowId === null) return;
  }
  const handled = await connector.handle(ctx, event);
  if (handled === false && rowId !== undefined) {
    await ctx.client.query('DELETE FROM events WHERE id = $1', [rowId]);
  }
}

// Procesa un batch ya validado. Todo ocurre dentro de una transaccion: o entra
// el batch entero, o no entra nada.
async function processBatch(payload, geo, ip) {
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    const install = await upsertInstall(client, payload, geo, ip);
    await ensureSession(client, payload, geo, ip);
    await fillSessionGeo(client, payload.session_id, geo);

    const ctx = {
      client,
      install,
      machine_id: payload.machine_id,
      session_id: payload.session_id,
      app_version: payload.app_version,
      os: payload.os,
      geo,
      ip,
    };

    for (const event of payload.events) await applyEvent(ctx, payload, event);

    await client.query('COMMIT');
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    if (err instanceof SessionOwnershipError) {
      console.warn('[ingest] batch_rechazado', {
        error: err.message,
        machine_id: payload.machine_id,
        session_id: payload.session_id,
      });
    } else {
      recordIngestFailure(payload, err);
    }
    throw err;
  } finally {
    if (client) client.release();
  }
}

const RETRY_AFTER_SECONDS = 30;

// Codigo HTTP que le dice a la app que hacer con el batch: 4xx descartarlo
// (reintentarlo no lo arregla), 503 conservarlo.
function failureResponse(res, err) {
  if (err instanceof SessionOwnershipError) return res.status(409).json({ error: 'session_id en uso', code: 'session_owned_by_other_machine' });
  // Clase 22 de PostgreSQL: dato imposible de guardar (p. ej. un \u0000).
  if (String(err.code).startsWith('22')) return res.status(400).json({ error: 'evento no almacenable' });
  res.setHeader('Retry-After', RETRY_AFTER_SECONDS);
  return res.status(503).json({ error: 'no disponible' });
}

// Directivas que la app lee en la respuesta. Hoy solo una: los canales que el
// panel ha marcado para volver a resolver.
async function pendingDirectives(machineId) {
  try {
    const { rows } = await pool.query(
      `SELECT platform, username FROM creators
        WHERE machine_id = $1 AND force_resolve = TRUE
        LIMIT 10`,
      [machineId]
    );
    return rows.length ? { re_resolve: rows } : {};
  } catch (_) {
    return {};
  }
}

// POST /api/ingest — schema v2, batch de eventos.
async function ingestHandler(req, res) {
  const parsed = parseBatch(req.body);
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });

  const payload = parsed.payload;
  const rawIp = clientIp(req);

  // La geolocalizacion no puede retrasar la respuesta: si tarda, este batch va
  // sin ella; queda en cache y el siguiente la completa.
  const geo = await Promise.race([
    geoFromIp(rawIp).catch(() => nullGeo()),
    delay(GEO_WAIT_MS, nullGeo(), { ref: false }),
  ]);

  // Se responde despues del COMMIT: la app solo borra su cola cuando el dato
  // ya esta guardado.
  try {
    await processBatch(payload, geo, normalizeIp(rawIp));
  } catch (err) {
    return failureResponse(res, err);
  }
  stats.count('events_accepted', payload.events.length);
  res.status(202).json({ ok: true, directives: await pendingDirectives(payload.machine_id) });
}

// POST /api/ingest/register — alta del secreto HMAC de una instalacion. Lo
// genera el cliente. 200 si queda registrado o ya era ese mismo secreto
// (status lo distingue); 409 con status 'mismatch' si el servidor tiene otro.
async function registerHandler(req, res, next) {
  const { machine_id: machineId, secret } = req.body || {};
  if (typeof machineId !== 'string' || !ID_RE.test(machineId)) {
    return res.status(400).json({ error: 'machine_id invalido' });
  }
  if (typeof secret !== 'string' || secret.length < 32 || secret.length > 256) {
    return res.status(400).json({ error: 'secret invalido' });
  }

  let status;
  try {
    status = await registerIngestSecret(machineId, secret, newUserId());
  } catch (err) {
    return next(err);
  }
  if (status === 'mismatch') {
    recordAuthEvent('register_mismatch');
    console.warn('[ingest] register_mismatch', { machine_id: machineId });
    return res.status(409).json({ error: 'machine_id ya registrado', status });
  }
  res.json({ ok: true, status });
}

// POST /api/ingest/recover — cambia el secreto usando un codigo de un solo uso.
// Mismo 403 para codigo erroneo, caducado o ya usado.
async function recoverHandler(req, res, next) {
  const { machine_id: machineId, code, secret } = req.body || {};
  const valid = typeof machineId === 'string' && ID_RE.test(machineId)
    && typeof code === 'string' && /^[0-9a-f]{32}$/.test(code)
    && typeof secret === 'string' && /^[0-9a-f]{64}$/.test(secret);
  if (!valid) return res.status(400).json({ error: 'peticion invalida' });

  let recovered;
  try {
    recovered = await recoverIngestSecret(machineId, code, secret);
  } catch (err) {
    return next(err);
  }
  auditRecovery(machineId, recovered);
  if (!recovered) return res.status(403).json({ error: 'codigo no valido' });
  res.json({ ok: true, status: 'recovered' });
}

// Deja rastro del uso del codigo, sin codigo ni secreto.
function auditRecovery(machineId, recovered) {
  recordAuthEvent(recovered ? 'recover_ok' : 'recover_rejected');
  console.warn('[audit]', JSON.stringify({
    event: 'ingest_secret_recovery', at: new Date().toISOString(),
    machine_id: machineId, result: recovered ? 'ok' : 'rechazado',
  }));
}

// POST /api/ping — contrato v1 antiguo, traducido al conector `app`.
async function legacyPingHandler(req, res) {
  const b = req.body || {};
  const event = String(b.event || '');
  if (!['startup', 'heartbeat', 'shutdown'].includes(event)) {
    return res.status(400).json({ error: 'event invalido' });
  }

  const translated = {
    schema: 2,
    machine_id: b.machine_id,
    session_id: b.session_id,
    app_version: b.app_version,
    os: { platform: null, release: b.os_version, arch: null, locale: null },
    events: [{
      connector: 'app',
      name: event,
      ts: new Date().toISOString(),
      props: {
        duration_minutes: b.session_duration_minutes,
        platforms_used: b.platforms_used,
      },
    }],
  };

  req.body = translated;
  return ingestHandler(req, res);
}

module.exports = {
  ingestHandler,
  legacyPingHandler,
  registerHandler,
  recoverHandler,
  ingestStatus,
  recordLegacyIngest,
  recordAuthEvent,
};
