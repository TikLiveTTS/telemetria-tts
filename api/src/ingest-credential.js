'use strict';

const crypto = require('crypto');
const { pool } = require('./db');

// Credencial HMAC por instalacion. Un secreto ya fijado solo se reemplaza con un
// codigo de recuperacion emitido desde el panel: ni el token compartido ni el
// machine_id bastan, y no hay ningun momento en que quede libre para otro.

function sameSecret(a, b) {
  const da = crypto.createHash('sha256').update(String(a)).digest();
  const db = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(da, db);
}

async function tryStore(machineId, secret, userId) {
  const { rowCount } = await pool.query(
    `INSERT INTO installs (machine_id, user_id, ingest_secret, ingest_secret_registered_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (machine_id) DO UPDATE SET
       ingest_secret = EXCLUDED.ingest_secret,
       ingest_secret_registered_at = EXCLUDED.ingest_secret_registered_at
     WHERE installs.ingest_secret IS NULL`,
    [machineId, userId, secret]
  );
  return rowCount > 0;
}

// 'registered'        el servidor no tenia secreto y ahora tiene este.
// 'already_registered' ya tenia exactamente este secreto (idempotente).
// 'mismatch'          tiene otro: no se toca, hace falta recuperacion administrativa.
// El INSERT ... WHERE ingest_secret IS NULL es atomico: dos registros simultaneos
// dan un unico ganador y el otro cae en la comparacion.
async function registerIngestSecret(machineId, secret, userId) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await tryStore(machineId, secret, userId)) return 'registered';
    const { rows } = await pool.query('SELECT ingest_secret FROM installs WHERE machine_id = $1', [machineId]);
    const stored = rows[0] && rows[0].ingest_secret;
    if (stored) return sameSecret(stored, secret) ? 'already_registered' : 'mismatch';
    // El secreto se borro entre el INSERT y el SELECT (reset administrativo): reintenta una vez.
  }
  return 'mismatch';
}

const GRANT_MINUTES = 60;

const hashCode = (code) => crypto.createHash('sha256').update(code).digest('hex');

// Recuperacion administrativa: emite un codigo que el usuario pega en su app.
// Uno vigente por instalacion (emitir otro anula el anterior). Devuelve null si
// la instalacion no existe.
async function issueRecoveryGrant(machineId) {
  const code = crypto.randomBytes(16).toString('hex');
  const { rows } = await pool.query(
    `INSERT INTO ingest_recovery_grants (machine_id, code_hash, expires_at)
     SELECT machine_id, $2, NOW() + make_interval(mins => $3::int) FROM installs WHERE machine_id = $1
     ON CONFLICT (machine_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at
     RETURNING expires_at`,
    [machineId, hashCode(code), GRANT_MINUTES]
  );
  return rows.length ? { code, expiresAt: rows[0].expires_at } : null;
}

// Codigos aun utilizables (sin el codigo ni su hash).
async function listRecoveryGrants() {
  const { rows } = await pool.query(
    'SELECT machine_id, expires_at FROM ingest_recovery_grants WHERE expires_at > NOW() ORDER BY expires_at'
  );
  return rows;
}

async function cancelRecoveryGrant(machineId) {
  const { rowCount } = await pool.query('DELETE FROM ingest_recovery_grants WHERE machine_id = $1', [machineId]);
  return rowCount > 0;
}

// Consume el codigo y cambia el secreto en una sola sentencia: de dos intentos
// simultaneos solo uno encuentra la autorizacion.
async function recoverIngestSecret(machineId, code, secret) {
  const { rowCount } = await pool.query(
    `WITH consumed AS (
       DELETE FROM ingest_recovery_grants
        WHERE machine_id = $1 AND code_hash = $2 AND expires_at > NOW()
       RETURNING machine_id
     )
     UPDATE installs SET ingest_secret = $3, ingest_secret_registered_at = NOW()
       FROM consumed WHERE installs.machine_id = consumed.machine_id`,
    [machineId, hashCode(code), secret]
  );
  return rowCount > 0;
}

module.exports = { registerIngestSecret, issueRecoveryGrant, listRecoveryGrants, cancelRecoveryGrant, recoverIngestSecret };
