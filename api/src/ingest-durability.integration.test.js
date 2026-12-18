'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

if (!process.env.TEST_DATABASE_URL) {
  test('durabilidad e idempotencia de la ingesta (requiere TEST_DATABASE_URL)', { skip: 'TEST_DATABASE_URL no definido' }, () => {});
} else {
  process.env.POSTGRES_URL = process.env.TEST_DATABASE_URL;
  process.env.ADMIN_USER ||= 'admin';
  process.env.ADMIN_PASSWORD ||= 'admin-password';
  process.env.SESSION_SECRET ||= '0123456789abcdef0123456789abcdef';
  process.env.INGEST_TOKEN ||= 'integration-token';

  const { migrate } = require('../db/migrate');
  const { pool } = require('./db');
  const { ingestHandler } = require('./ingest');

  const clean = () => pool.query(`DELETE FROM installs WHERE machine_id LIKE 'dur\\_%'`);
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  const event = (name, extra = {}) => ({ connector: 'app', name, ts: ago(0), props: {}, event_id: crypto.randomUUID(), ...extra });

  async function send(machineId, sessionId, events) {
    const reply = { headers: {} };
    const res = {
      setHeader(name, value) { reply.headers[name] = value; },
      status(code) { reply.code = code; return this; },
      json(body) { reply.body = body; return this; },
    };
    const body = { machine_id: machineId, session_id: sessionId, os: {}, events };
    await ingestHandler({ body, headers: {}, socket: { remoteAddress: '127.0.0.1' } }, res);
    return reply;
  }

  const stored = async (machineId) => (await one('SELECT COUNT(*)::int AS n FROM events WHERE machine_id = $1', [machineId])).n;

  test.before(async () => { await migrate(); await clean(); });
  test.after(async () => { await clean(); await pool.end(); });

  test('el 202 llega con el dato ya guardado y un reenvío no duplica ni vuelve a sumar', async () => {
    const session = crypto.randomUUID();
    const events = [event('startup', { ts: ago(10) }), event('shutdown', { props: { duration_minutes: 10 } })];
    assert.equal((await send('dur_replay', session, events)).code, 202);
    assert.equal(await stored('dur_replay'), 2);
    assert.equal((await send('dur_replay', session, events)).code, 202);
    assert.equal(await stored('dur_replay'), 2);
    assert.equal((await one('SELECT total_minutes AS m FROM installs WHERE machine_id = $1', ['dur_replay'])).m, 10);
  });

  test('el mismo lote enviado a la vez se guarda y se suma una sola vez', async () => {
    const session = crypto.randomUUID();
    await send('dur_race', session, [event('startup', { ts: ago(10) })]);
    const events = [event('shutdown', { props: { duration_minutes: 7 } })];
    const replies = await Promise.all(Array.from({ length: 6 }, () => send('dur_race', session, events)));
    assert.ok(replies.every((r) => r.code === 202));
    assert.equal(await stored('dur_race'), 2);
    assert.equal((await one('SELECT total_minutes AS m FROM installs WHERE machine_id = $1', ['dur_race'])).m, 7);
  });

  test('sin event_id (cliente anterior) se acepta como antes', async () => {
    const session = crypto.randomUUID();
    const events = [{ connector: 'tts', name: 'spoken', ts: ago(0), props: { count: 3 } }];
    await send('dur_legacy', session, events);
    await send('dur_legacy', session, events);
    assert.equal(await stored('dur_legacy'), 2);
  });

  test('la salud de la cola que envía la app se guarda', async () => {
    const props = { queued: 3, oldest_age_s: 60, dropped_overflow: 1 };
    await send('dur_health', crypto.randomUUID(), [event('queue_health', { connector: 'telemetry', props })]);
    assert.equal(await stored('dur_health'), 1);
  });

  test('códigos que indican si conservar o descartar el lote', async () => {
    const session = crypto.randomUUID();
    await send('dur_owner', session, [event('startup')]);
    const intruder = await send('dur_intruder', session, [event('heartbeat')]);
    assert.deepEqual([intruder.code, intruder.body.code], [409, 'session_owned_by_other_machine']);

    const unstorable = await send('dur_bad', crypto.randomUUID(), [event('spoken', { connector: 'tts', props: { text: 'a\u0000b' } })]);
    assert.equal(unstorable.code, 400);

    await pool.query('ALTER TABLE events RENAME TO events_offline');
    try {
      const down = await send('dur_down', crypto.randomUUID(), [event('startup')]);
      assert.equal(down.code, 503);
      assert.equal(down.headers['Retry-After'], 30);
    } finally {
      await pool.query('ALTER TABLE events_offline RENAME TO events');
    }
    assert.equal(await stored('dur_down'), 0);
  });

  test('un shutdown atrasado de la ejecución anterior no cierra la sesión nueva', async () => {
    const session = crypto.randomUUID();
    await send('dur_queued', session, [
      event('heartbeat', { ts: ago(2880) }),
      event('shutdown', { ts: ago(2875), props: { duration_minutes: 600 } }),
      event('startup'),
    ]);
    const row = await one('SELECT ended_at, session_duration_minutes AS d FROM sessions WHERE session_id = $1', [session]);
    assert.deepEqual(row, { ended_at: null, d: null });
  });
}
