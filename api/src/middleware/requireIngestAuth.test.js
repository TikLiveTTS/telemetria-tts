'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const secrets = { 'machine-a': 'a'.repeat(64), 'machine-b': 'b'.repeat(64) };
const sessionOwners = { '11111111-1111-1111-1111-111111111111': 'machine-b' };
const committed = [];

function fakeQuery(sql, params) {
  if (sql.includes('SELECT ingest_secret')) {
    if (params[0] === 'machine-db-error') throw new Error('db caida');
    const secret = secrets[params[0]];
    return { rows: secret ? [{ ingest_secret: secret }] : [] };
  }
  if (sql.includes('SELECT machine_id FROM sessions')) {
    const owner = sessionOwners[params[0]];
    return { rows: owner ? [{ machine_id: owner }] : [] };
  }
  if (sql === 'COMMIT') committed.push(true);
  return { rows: [{}], rowCount: 1 };
}

function stub(file, exports) {
  const id = path.join(__dirname, '..', file);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub('config.js', { ingestToken: 'shared-token', maxEventsPerBatch: 100 });
stub('db.js', {
  pool: {
    query: async (sql, params) => fakeQuery(sql, params),
    connect: async () => ({ query: async (sql, params) => fakeQuery(sql, params), release() {} }),
  },
});
stub('geo.js', {
  geoFromIp: async () => ({ lat: null }),
  clientIp: () => '1.2.3.4',
  normalizeIp: (ip) => ip,
  nullGeo: () => ({ lat: null }),
});

const { requireIngestAuth, sign } = require('./requireIngestAuth');
const { ingestHandler, ingestStatus } = require('../ingest');

const SESSION = '22222222-2222-2222-2222-222222222222';
let nonceSeq = 0;

function request({ machineId, sessionId = SESSION, secret, headers = {} }) {
  const body = {
    machine_id: machineId, session_id: sessionId, os: {},
    events: [{ connector: 'unknown', name: 'noop', props: {} }],
  };
  const all = { ...headers };
  if (secret) {
    const signed = { machineId, sessionId, ts: String(Date.now()), nonce: `n${++nonceSeq}` };
    all['x-ingest-ts'] = signed.ts;
    all['x-ingest-nonce'] = signed.nonce;
    all['x-ingest-signature'] = sign(secret, signed);
  }
  return { body, get: (h) => all[h.toLowerCase()] };
}

function run(req) {
  return new Promise((resolve) => {
    const res = {
      status(code) { this.code = code; return this; },
      json() { resolve(this.code); },
    };
    requireIngestAuth(req, res, (err) => resolve(err || 'next'));
  });
}

test('acepta un batch firmado con el secreto de su machine_id', async () => {
  assert.equal(await run(request({ machineId: 'machine-a', secret: secrets['machine-a'] })), 'next');
});

test('rechaza un batch firmado con el secreto de otra maquina', async () => {
  assert.equal(await run(request({ machineId: 'machine-a', secret: secrets['machine-b'] })), 401);
});

test('rechaza machine_id sin secreto registrado', async () => {
  assert.equal(await run(request({ machineId: 'machine-x', secret: 'c'.repeat(64) })), 401);
});

test('rechaza reuso de nonce y ts fuera de ventana', async () => {
  const req = request({ machineId: 'machine-a', secret: secrets['machine-a'] });
  assert.equal(await run(req), 'next');
  assert.equal(await run(req), 401);

  const stale = { machineId: 'machine-a', sessionId: SESSION, ts: String(Date.now() - 6 * 60 * 1000), nonce: 'old' };
  const headers = { 'x-ingest-ts': stale.ts, 'x-ingest-nonce': stale.nonce, 'x-ingest-signature': sign(secrets['machine-a'], stale) };
  assert.equal(await run(request({ machineId: 'machine-a', headers })), 401);
});

test('sin firma usa el token compartido (legacy) y lo cuenta', async () => {
  const before = ingestStatus().legacy_ingest_batches;
  assert.equal(await run(request({ machineId: 'machine-a', headers: { 'x-ingest-token': 'shared-token' } })), 'next');
  assert.equal(await run(request({ machineId: 'machine-a', headers: { 'x-ingest-token': 'mal' } })), 401);
  // Firma incompleta = legacy.
  assert.equal(await run(request({ machineId: 'machine-a', headers: { 'x-ingest-signature': 'ab', 'x-ingest-token': 'shared-token' } })), 'next');
  assert.equal(ingestStatus().legacy_ingest_batches, before + 2);
});

const TOKEN = { 'x-ingest-token': 'shared-token' };
const count = (name) => ingestStatus()[name];

test('firma que no coincide + token bueno: pasa y se cuenta como fallback_bad_signature', async () => {
  const before = { bad: count('auth_fallback_bad_signature'), legacy: count('legacy_ingest_batches') };
  assert.equal(await run(request({ machineId: 'machine-a', secret: secrets['machine-b'], headers: TOKEN })), 'next');
  assert.equal(count('auth_fallback_bad_signature'), before.bad + 1);
  assert.equal(count('legacy_ingest_batches'), before.legacy);
});

test('secreto inexistente + token bueno: pasa y se cuenta como fallback_no_secret', async () => {
  const before = count('auth_fallback_no_secret');
  assert.equal(await run(request({ machineId: 'machine-x', secret: 'c'.repeat(64), headers: TOKEN })), 'next');
  assert.equal(count('auth_fallback_no_secret'), before + 1);
});

test('firma mala + token malo o ausente: 401 y se cuenta como rejected_bad_token', async () => {
  const before = count('auth_rejected_bad_token');
  assert.equal(await run(request({ machineId: 'machine-a', secret: secrets['machine-b'], headers: { 'x-ingest-token': 'mal' } })), 401);
  assert.equal(await run(request({ machineId: 'machine-x', secret: 'c'.repeat(64) })), 401);
  assert.equal(count('auth_rejected_bad_token'), before + 2);
});

test('ts caducado se rechaza aunque el token sea bueno', async () => {
  const before = count('auth_rejected_stale_ts');
  const stale = { machineId: 'machine-a', sessionId: SESSION, ts: String(Date.now() - 6 * 60 * 1000), nonce: 'old-token' };
  const headers = { ...TOKEN, 'x-ingest-ts': stale.ts, 'x-ingest-nonce': stale.nonce, 'x-ingest-signature': sign(secrets['machine-a'], stale) };
  assert.equal(await run(request({ machineId: 'machine-a', headers })), 401);
  assert.equal(count('auth_rejected_stale_ts'), before + 1);
});

test('nonce reutilizado con firma valida se rechaza aunque el token sea bueno', async () => {
  const before = count('auth_rejected_replayed_nonce');
  const req = request({ machineId: 'machine-a', secret: secrets['machine-a'], headers: TOKEN });
  assert.equal(await run(req), 'next');
  assert.equal(await run(req), 401);
  assert.equal(count('auth_rejected_replayed_nonce'), before + 1);
});

test('nonce ya consumido no pasa por el fallback con una firma incorrecta', async () => {
  const req = request({ machineId: 'machine-a', secret: secrets['machine-a'], headers: TOKEN });
  assert.equal(await run(req), 'next');
  const before = count('auth_rejected_replayed_nonce');
  const nonce = req.get('x-ingest-nonce');
  const forged = { ...req, get: (h) => (h.toLowerCase() === 'x-ingest-signature' ? 'ab'.repeat(32) : req.get(h)) };
  assert.equal(forged.get('x-ingest-nonce'), nonce);
  assert.equal(await run(forged), 401);
  assert.equal(count('auth_rejected_replayed_nonce'), before + 1);
});

test('un error de la BD no se interpreta como secreto inexistente', async () => {
  const names = ['auth_fallback_no_secret', 'auth_fallback_bad_signature', 'auth_rejected_bad_token'];
  const before = names.map(count);
  const result = await run(request({ machineId: 'machine-db-error', secret: 'c'.repeat(64), headers: TOKEN }));
  assert.ok(result instanceof Error, 'next(err) en vez de aceptar o dar 401');
  assert.deepEqual(names.map(count), before);
});

test('firma valida no toca los contadores de fallback ni de rechazo', async () => {
  const names = ['legacy_ingest_batches', 'auth_fallback_no_secret', 'auth_fallback_bad_signature',
    'auth_rejected_stale_ts', 'auth_rejected_replayed_nonce', 'auth_rejected_bad_token'];
  const before = names.map(count);
  assert.equal(await run(request({ machineId: 'machine-a', secret: secrets['machine-a'], headers: TOKEN })), 'next');
  assert.deepEqual(names.map(count), before);
});

test('rechaza el batch si el session_id pertenece a otra maquina', async () => {
  const res = { status() { return this; }, json() {} };
  committed.length = 0;
  await ingestHandler(request({ machineId: 'machine-a', sessionId: '11111111-1111-1111-1111-111111111111' }), res);
  assert.equal(committed.length, 0);
  await ingestHandler(request({ machineId: 'machine-b', sessionId: '11111111-1111-1111-1111-111111111111' }), res);
  assert.equal(committed.length, 1);
});

test('el 401 por reloj desfasado lleva la hora del servidor; re-firmando con ella pasa', async () => {
  const clientClock = Date.now() - 3 * 3600 * 1000;
  const headersAt = (ts, nonce) => {
    const signed = { machineId: 'machine-a', sessionId: SESSION, ts: String(ts), nonce };
    return { 'x-ingest-ts': signed.ts, 'x-ingest-nonce': nonce, 'x-ingest-signature': sign(secrets['machine-a'], signed) };
  };
  const reply = await new Promise((resolve) => {
    const res = { status(code) { this.code = code; return this; }, json(body) { resolve({ code: this.code, body }); } };
    requireIngestAuth(request({ machineId: 'machine-a', headers: headersAt(clientClock, 'skew-1') }), res, resolve);
  });
  assert.equal(reply.code, 401);
  assert.equal(reply.body.code, 'stale_timestamp');
  const offset = reply.body.server_time - clientClock;
  assert.equal(await run(request({ machineId: 'machine-a', headers: headersAt(clientClock + offset, 'skew-2') })), 'next');
});
