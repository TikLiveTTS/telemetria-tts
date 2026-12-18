'use strict';

const crypto = require('crypto');
const { pool } = require('../db');
const { requireIngestToken, hasValidIngestToken } = require('./requireIngestToken');
const { recordLegacyIngest, recordAuthEvent } = require('../ingest');
const stats = require('../ingest-stats');

const SIGNATURE_WINDOW_MS = 5 * 60 * 1000;

// ponytail: nonces en memoria, se pierden al reiniciar la API (una firma de los
// ultimos 5 min podria reusarse una vez tras un reinicio). Moverlo a Redis/PG
// si hay varias replicas o si ese hueco importa.
const recentNonces = new Map(); // machine_id -> Map(nonce -> visto_en_ms)

const sweep = setInterval(() => {
  const cutoff = Date.now() - SIGNATURE_WINDOW_MS;
  for (const [machineId, nonces] of recentNonces) {
    for (const [nonce, seenAt] of nonces) if (seenAt < cutoff) nonces.delete(nonce);
    if (nonces.size === 0) recentNonces.delete(machineId);
  }
}, 60 * 1000);
if (sweep.unref) sweep.unref();

function readSignedRequest(req) {
  const signature = req.get('X-Ingest-Signature');
  const ts = req.get('X-Ingest-Ts');
  const nonce = req.get('X-Ingest-Nonce');
  const body = req.body || {};
  if (!signature || !ts || !nonce || !body.machine_id || !body.session_id) return null;
  return {
    signature, ts, nonce,
    machineId: String(body.machine_id),
    sessionId: String(body.session_id),
  };
}

function hexEqual(a, b) {
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// X-Ingest-Ts: epoch en milisegundos.
function isFresh(ts) {
  const sentAt = Number(ts);
  return Number.isFinite(sentAt) && Math.abs(Date.now() - sentAt) <= SIGNATURE_WINDOW_MS;
}

function nonceSeen(machineId, nonce) {
  const nonces = recentNonces.get(machineId);
  return Boolean(nonces && nonces.has(nonce));
}

function consumeNonce(machineId, nonce) {
  const nonces = recentNonces.get(machineId) || new Map();
  if (nonces.has(nonce)) return false;
  nonces.set(nonce, Date.now());
  recentNonces.set(machineId, nonces);
  return true;
}

async function findIngestSecret(machineId) {
  const { rows } = await pool.query(
    'SELECT ingest_secret FROM installs WHERE machine_id = $1 AND ingest_secret IS NOT NULL',
    [machineId]
  );
  return rows.length ? rows[0].ingest_secret : null;
}

function sign(secret, { machineId, sessionId, ts, nonce }) {
  return crypto.createHmac('sha256', secret)
    .update(`${machineId}.${sessionId}.${ts}.${nonce}`)
    .digest('hex');
}

// Devuelve por que se acepta o se rechaza una peticion firmada:
//  'ok' | 'stale_ts' | 'no_secret' | 'bad_signature' | 'replayed_nonce'.
// El nonce solo se consume con firma valida (un fallback no lo gasta), pero uno
// ya consumido se rechaza antes de mirar la firma: no se puede rescatar por token.
async function verifySignedRequest(signed) {
  if (!isFresh(signed.ts)) return 'stale_ts';
  if (nonceSeen(signed.machineId, signed.nonce)) return 'replayed_nonce';
  const secret = await findIngestSecret(signed.machineId);
  if (!secret) return 'no_secret';
  if (!hexEqual(sign(secret, signed), signed.signature)) return 'bad_signature';
  return consumeNonce(signed.machineId, signed.nonce) ? 'ok' : 'replayed_nonce';
}

// Motivos que caen al token compartido: el servidor no puede comprobar la firma
// (secreto ausente o desincronizado), no es que la peticion sea sospechosa.
const FALLBACK_REASONS = {
  no_secret: 'auth_fallback_no_secret',
  bad_signature: 'auth_fallback_bad_signature',
};
const REJECT_REASONS = { stale_ts: 'auth_rejected_stale_ts', replayed_nonce: 'auth_rejected_replayed_nonce' };

function unauthorized(res, metric, machineId, detail) {
  recordAuthEvent(metric, machineId);
  return res.status(401).json({ error: 'Unauthorized', ...detail });
}

// Con el reloj desviado la app no puede firmar dentro de la ventana. Se le dice
// la hora del servidor para que corrija su desfase y vuelva a FIRMAR; la
// ventana no cambia y la hora no sirve a quien no tenga el secreto.
const rejectionDetail = (reason) => (reason === 'stale_ts' ? { code: 'stale_timestamp', server_time: Date.now() } : undefined);

// Firma HMAC por instalacion; sin cabeceras de firma completas cae al token
// compartido (clientes viejos o a medio actualizar). Con firma, el secreto
// ausente o la firma distinta tambien caen al token; ts caducado y nonce
// repetido se rechazan siempre.
async function requireIngestAuth(req, res, next) {
  const signed = readSignedRequest(req);
  if (!signed) {
    return requireIngestToken(req, res, () => {
      recordLegacyIngest();
      next();
    });
  }
  let reason;
  try {
    reason = await verifySignedRequest(signed);
  } catch (err) {
    return next(err);
  }
  if (reason === 'ok') {
    stats.count('auth_signed_ok');
    return next();
  }
  if (REJECT_REASONS[reason]) return unauthorized(res, REJECT_REASONS[reason], signed.machineId, rejectionDetail(reason));
  if (!hasValidIngestToken(req)) return unauthorized(res, 'auth_rejected_bad_token', signed.machineId);
  recordAuthEvent(FALLBACK_REASONS[reason], signed.machineId);
  next();
}

module.exports = { requireIngestAuth, sign };
