'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

if (!process.env.TEST_DATABASE_URL) {
  test('la ingesta no guarda la IP (requiere TEST_DATABASE_URL)', { skip: 'TEST_DATABASE_URL no definido' }, () => {});
} else {
  process.env.POSTGRES_URL = process.env.TEST_DATABASE_URL;
  process.env.ADMIN_USER ||= 'admin';
  process.env.ADMIN_PASSWORD ||= 'admin-password';
  process.env.SESSION_SECRET ||= '0123456789abcdef0123456789abcdef';
  process.env.INGEST_TOKEN ||= 'integration-token';

  const { migrate } = require('../db/migrate');
  const { pool } = require('./db');
  const { ingestHandler } = require('./ingest');

  const clean = () => pool.query(`DELETE FROM installs WHERE machine_id LIKE 'priv\\_%'`);
  test.before(async () => { await migrate(); await clean(); });
  test.after(async () => { await clean(); await pool.end(); });

  test('los registros nuevos no llevan IP y los históricos se quedan como estaban', async () => {
    await pool.query(`INSERT INTO installs (machine_id, user_id, ip) VALUES ('priv_old', 'usr_priv', '203.0.113.9')`);
    const res = { setHeader() {}, status() { return this; }, json() { return this; } };
    for (const machine_id of ['priv_old', 'priv_new']) {
      const body = { machine_id, session_id: crypto.randomUUID(), os: {}, events: [{ connector: 'app', name: 'startup' }] };
      await ingestHandler({ body, headers: {}, socket: { remoteAddress: '127.0.0.1' } }, res);
    }
    const ipsOf = async (table) => (await pool.query(
      `SELECT machine_id, ip FROM ${table} WHERE machine_id LIKE 'priv\\_%' ORDER BY machine_id`
    )).rows.map((r) => r.ip);
    assert.deepEqual(await ipsOf('sessions'), [null, null]);
    assert.deepEqual(await ipsOf('installs'), [null, '203.0.113.9']);
  });
}
