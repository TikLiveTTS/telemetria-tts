'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

function stub(file, exports) {
  const id = path.join(__dirname, file);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

let outcome = 'registered';
let resetResult = true;
stub('config.js', { ingestToken: 'shared-token', maxEventsPerBatch: 100 });
stub('db.js', { pool: { query: async () => ({ rows: [], rowCount: 0 }) } });
stub('geo.js', { geoFromIp: async () => ({}), clientIp: () => '1.1.1.1', normalizeIp: (i) => i, nullGeo: () => ({}) });
stub('ingest-credential.js', {
  registerIngestSecret: async () => { if (outcome instanceof Error) throw outcome; return outcome; },
  resetIngestSecret: async () => resetResult,
});

const { registerHandler, ingestStatus } = require('./ingest');

const SECRET = 'a'.repeat(64);

function call(body) {
  return new Promise((resolve) => {
    const res = {
      status(code) { this.code = code; return this; },
      json(payload) { resolve({ code: this.code || 200, payload }); },
    };
    registerHandler({ body }, res, (err) => resolve({ err }));
  });
}

test('registro nuevo e idempotente devuelven 200 con su status', async () => {
  outcome = 'registered';
  assert.deepEqual(await call({ machine_id: 'machine-a', secret: SECRET }), { code: 200, payload: { ok: true, status: 'registered' } });
  outcome = 'already_registered';
  assert.deepEqual(await call({ machine_id: 'machine-a', secret: SECRET }), { code: 200, payload: { ok: true, status: 'already_registered' } });
});

test('mismatch devuelve 409 con status y cuenta la metrica', async () => {
  outcome = 'mismatch';
  const before = ingestStatus().register_mismatch;
  const { code, payload } = await call({ machine_id: 'machine-a', secret: SECRET });
  assert.equal(code, 409);
  assert.equal(payload.status, 'mismatch');
  assert.equal(ingestStatus().register_mismatch, before + 1);
});

test('entradas invalidas dan 400 y un error de BD va a next(err), no a 409', async () => {
  assert.equal((await call({ machine_id: 'x', secret: SECRET })).code, 400);
  assert.equal((await call({ machine_id: 'machine-a', secret: 'corto' })).code, 400);
  outcome = new Error('db caida');
  assert.ok((await call({ machine_id: 'machine-a', secret: SECRET })).err instanceof Error);
});
