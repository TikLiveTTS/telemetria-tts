'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

if (!process.env.TEST_DATABASE_URL) {
  test('serie de actividad (requiere TEST_DATABASE_URL)', { skip: 'TEST_DATABASE_URL no definido' }, () => {});
} else {
  process.env.POSTGRES_URL = process.env.TEST_DATABASE_URL;
  process.env.ADMIN_USER ||= 'admin';
  process.env.ADMIN_PASSWORD ||= 'admin-password';
  process.env.SESSION_SECRET ||= '0123456789abcdef0123456789abcdef';
  process.env.INGEST_TOKEN ||= 'integration-token';

  const { migrate } = require('../db/migrate');
  const { pool } = require('./db');
  const dashboard = require('./queries/dashboard');

  const reset = () => pool.query('TRUNCATE installs, sessions CASCADE');
  test.before(async () => { await migrate(); await reset(); });
  test.after(async () => { await reset(); await pool.end(); });

  test('antes del primer dato la serie deja hueco; después, cero es cero', async () => {
    await pool.query(`INSERT INTO installs (machine_id, user_id) VALUES ('daily1', 'u1')`);
    await pool.query(
      `INSERT INTO sessions (session_id, machine_id, started_at)
       VALUES (gen_random_uuid(), 'daily1', NOW() - INTERVAL '3 days')`
    );
    for (const unit of ['day', 'week', 'month']) {
      assert.ok((await dashboard.daily(30, unit)).length, unit);
    }
    const sessions = (await dashboard.daily(7)).map((r) => r.sessions);
    assert.deepEqual(sessions, [null, null, null, 1, 0, 0, 0]);
  });
}
