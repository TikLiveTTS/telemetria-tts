'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

if (!process.env.TEST_DATABASE_URL) {
  test('integración de métricas (requiere TEST_DATABASE_URL)', { skip: 'TEST_DATABASE_URL no definido' }, () => {});
} else {
  process.env.POSTGRES_URL = process.env.TEST_DATABASE_URL;
  process.env.ADMIN_USER ||= 'admin';
  process.env.ADMIN_PASSWORD ||= 'admin-password';
  process.env.SESSION_SECRET ||= '0123456789abcdef0123456789abcdef';
  process.env.INGEST_TOKEN ||= 'integration-token';

  const { migrate } = require('../db/migrate');
  const { pool } = require('./db');
  const dashboard = require('./queries/dashboard');
  const insights = require('./queries/insights');
  const analysis = require('./queries/analysis');

  const TZ = process.env.TZ_DISPLAY || 'America/Guayaquil';
  const reset = () => pool.query('TRUNCATE installs, sessions, events CASCADE');

  test.before(async () => { await migrate(); });
  test.after(async () => { await reset(); await pool.end(); });

  test('quien nunca conectó cuenta como "Nunca" y no entra en la mediana', async () => {
    await reset();
    await pool.query(
      `INSERT INTO installs (machine_id, user_id, first_seen_at) VALUES
         ('never1', 'u1', NOW() - INTERVAL '1 hour'), ('never2', 'u2', NOW() - INTERVAL '1 hour'),
         ('conn1', 'u3', NOW() - INTERVAL '1 hour')`
    );
    await pool.query(
      `INSERT INTO events (machine_id, connector, name, ts)
       VALUES ('conn1', 'platforms', 'connected', NOW() - INTERVAL '50 minutes')`
    );

    const { first_use: firstUse } = await insights.activation(30);
    const users = Object.fromEntries(firstUse.rows.map((r) => [r.bucket, r.users]));
    assert.equal(users.Nunca, 2);
    assert.equal(users['<1 min'], 0);
    assert.equal(users['5-15 min'], 1);
    assert.equal(firstUse.median_min, 10);

    const rows = await analysis.analysisRows();
    const minutes = rows.map((r) => r.minutes_to_first_connect).sort();
    assert.deepEqual(minutes, ['10.0', null, null]);
  });

  test('los activos del Resumen coinciden con el MAU de Hábitos, también en el borde', async () => {
    await reset();
    await pool.query(`INSERT INTO installs (machine_id, user_id) VALUES ('out', 'u1'), ('in', 'u2'), ('now', 'u3')`);
    // 23:59 del dia -30 queda fuera; 00:00 del dia -29 queda dentro.
    await pool.query(
      `INSERT INTO sessions (session_id, machine_id, started_at) VALUES
         (gen_random_uuid(), 'out', (((NOW() AT TIME ZONE $1)::date - 30)::timestamp + INTERVAL '23 hours 59 minutes 59 seconds') AT TIME ZONE $1),
         (gen_random_uuid(), 'in', (((NOW() AT TIME ZONE $1)::date - 29)::timestamp) AT TIME ZONE $1),
         (gen_random_uuid(), 'now', NOW()),
         -- Periodo anterior: cuenta hasta la misma hora de hace 30 dias.
         (gen_random_uuid(), 'in', NOW() - INTERVAL '31 days')`, [TZ]
    );

    const summary = await dashboard.summary(30);
    const stickiness = await insights.habitSection('stickiness', 30);
    assert.equal(summary.active_period, 2);
    assert.equal(stickiness.at(-1).mau, 2);
    assert.equal(summary.active_prev_period, 1);
  });
}
