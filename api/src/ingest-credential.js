'use strict';

const crypto = require('crypto');
const { pool } = require('./db');

// Credencial HMAC por instalacion. Un secreto ya fijado solo se puede borrar por
// recuperacion administrativa (resetIngestSecret): ni el token compartido ni el
// machine_id bastan para reemplazarlo.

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

// Recuperacion administrativa: deja la instalacion sin secreto para que vuelva a
// registrarse. Solo esa fila; el resto de datos de la instalacion no se toca.
async function resetIngestSecret(machineId) {
  const { rowCount } = await pool.query(
    `UPDATE installs SET ingest_secret = NULL, ingest_secret_registered_at = NULL
     WHERE machine_id = $1 AND ingest_secret IS NOT NULL`,
    [machineId]
  );
  return rowCount > 0;
}

module.exports = { registerIngestSecret, resetIngestSecret };
