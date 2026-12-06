'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

process.env.POSTGRES_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost/unused';
process.env.ADMIN_USER ||= 'admin';
process.env.ADMIN_PASSWORD ||= 'admin-password';
process.env.SESSION_SECRET ||= '0123456789abcdef0123456789abcdef';
process.env.INGEST_TOKEN ||= 'integration-token';

const { pool } = require('./db');
const { parseFirstSessionBatch, storeBatch, markReturned, purgeExpired } = require('./first-session');

const event = (name, ms = 0, props = {}) => ({
  event_id: crypto.randomUUID(), name, seq: ms, ts: new Date().toISOString(),
  ms_since_install: ms, ms_since_session_start: ms, props,
});
const body = (machine_id, events) => ({ machine_id, session_id: crypto.randomUUID(), app_version: '9.9.9', events });

test('descarta batches y eventos mal formados', () => {
  assert.equal(parseFirstSessionBatch(null, 50), null);
  assert.equal(parseFirstSessionBatch(body('maquina-1', []), 50), null);
  assert.equal(parseFirstSessionBatch(body('maquina-1', [event('sin_punto')]), 50), null);

  const batch = parseFirstSessionBatch(body('maquina-1', [event('connect.failed', -5, { texto: 'x'.repeat(3000) })]), 50);
  assert.deepEqual(batch.events[0].props, {});
  assert.equal(batch.events[0].ms_since_install, 0);
});

if (!process.env.TEST_DATABASE_URL) {
  test('integración de primera sesión (requiere TEST_DATABASE_URL)', { skip: 'TEST_DATABASE_URL no definido' }, () => {});
} else {
  const { migrate } = require('../db/migrate');
  const store = (id, events) => storeBatch(parseFirstSessionBatch(body(id, events), 50));
  const row = async (id) => (await pool.query('SELECT * FROM fs_installs WHERE machine_id = $1', [id])).rows[0];
  const countEvents = async (id) =>
    (await pool.query('SELECT COUNT(*)::int AS n FROM fs_events WHERE machine_id = $1', [id])).rows[0].n;
  const openings = async (id, hoursLater) => {
    await pool.query('INSERT INTO installs (machine_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, `u_${id}`]);
    for (const hours of hoursLater) {
      await pool.query(
        `INSERT INTO sessions (session_id, machine_id, started_at)
         VALUES ($1, $2, NOW() + make_interval(hours => $3::int))`,
        [crypto.randomUUID(), id, hours]
      );
    }
  };

  test('ciclo de vida de la primera sesión', async (t) => {
    await migrate();
    const ids = ['fs-nueva', 'fs-vieja', 'fs-volvio', 'fs-insiste'];
    t.after(async () => {
      await pool.query('DELETE FROM fs_installs WHERE machine_id = ANY($1)', [ids]);
      await pool.query('DELETE FROM installs WHERE machine_id = ANY($1)', [ids]);
      await pool.end();
    });

    const failed = event('connect.failed', 200, { code: 'timeout', screen: 'chat' });
    assert.equal(await store('fs-nueva', [event('app.first_open', 10), failed]), true);
    await store('fs-nueva', [failed, event('session.heartbeat', 900), event('app.first_open', 500)]);
    const summary = await row('fs-nueva');
    assert.equal(await countEvents('fs-nueva'), 4, 'el reintento no duplica');
    assert.equal(Number(summary.steps['app.first_open']), 10, 'queda la primera vez');
    assert.equal(summary.last_event, 'app.first_open');
    assert.equal(summary.last_screen, 'chat');
    assert.equal(summary.last_error.code, 'timeout');

    await pool.query(
      `INSERT INTO installs (machine_id, user_id, first_seen_at) VALUES ('fs-vieja', 'u_vieja', NOW() - INTERVAL '10 days')`
    );
    assert.equal(await store('fs-vieja', [event('app.first_open')]), false, 'usuario existente fuera');

    await store('fs-volvio', [event('app.first_open')]);
    await store('fs-insiste', [event('app.first_open')]);
    await openings('fs-volvio', [0, 1, 30]);
    await openings('fs-insiste', [0, 1, 2]);
    await markReturned();
    assert.ok((await row('fs-volvio')).returned_at);
    assert.equal(await countEvents('fs-volvio'), 0);
    assert.equal(await store('fs-volvio', [event('app.closing')]), false);
    assert.equal((await row('fs-insiste')).returned_at, null, 'reabrir el primer día no es volver');

    const panel = require('./queries/first-session');
    const filtros = (extra) => panel.parseFilters(extra);
    const data = await panel.overview(filtros({}));
    assert.equal(data.funnel[0].label, 'Abrió la app');
    assert.ok(data.funnel[0].installs >= 3);
    assert.equal(data.failures.find((f) => f.reason === null && f.name === 'connect.failed').installs, 1);
    const volvieron = await panel.cohort(filtros({ status: 'returned' }));
    assert.deepEqual(volvieron.map((r) => r.machine_id).filter((id) => ids.includes(id)), ['fs-volvio']);
    assert.equal((await panel.cohort(filtros({ status: '15' }))).filter((r) => ids.includes(r.machine_id)).length, 0);

    await pool.query(`UPDATE fs_installs SET created_at = NOW() - INTERVAL '91 days' WHERE machine_id = 'fs-nueva'`);
    await purgeExpired();
    assert.equal(await row('fs-nueva'), undefined);
    assert.equal(await countEvents('fs-nueva'), 0);
  });
}

test('los filtros del apartado Nuevos solo aceptan valores conocidos', () => {
  const { parseFilters } = require('./queries/first-session');
  assert.deepEqual(parseFilters({ days: '5', status: 'x; DROP', never: 'si' }), { days: 90, status: 'all', never: false });
  assert.deepEqual(parseFilters({ days: '30', status: '60', never: '1' }), { days: 30, status: '60', never: true });
});
