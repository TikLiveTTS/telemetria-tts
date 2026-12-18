'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

if (!process.env.TEST_DATABASE_URL) {
  test('salud de la ingesta (requiere TEST_DATABASE_URL)', { skip: 'TEST_DATABASE_URL no definido' }, () => {});
} else {
  process.env.POSTGRES_URL = process.env.TEST_DATABASE_URL;
  process.env.ADMIN_USER ||= 'admin';
  process.env.ADMIN_PASSWORD ||= 'admin-password';
  process.env.SESSION_SECRET ||= '0123456789abcdef0123456789abcdef';
  process.env.INGEST_TOKEN ||= 'integration-token';

  const { migrate } = require('../db/migrate');
  const { pool } = require('./db');
  const stats = require('./ingest-stats');

  test.before(async () => {
    await migrate();
    await pool.query('TRUNCATE ingest_stats_hourly, ingest_issue_daily');
  });
  test.after(() => pool.end());

  test('acumula entre volcados y cuenta instalaciones únicas, no repeticiones', async () => {
    const express = require('express');
    const app = express();
    app.use(stats.track);
    app.get('/', (req, res) => res.status(401).end());
    const server = app.listen(0);
    const url = `http://127.0.0.1:${server.address().port}/`;
    await fetch(url);
    stats.affected('auth_fallback_no_secret', 'machine-a');
    await stats.flush();
    await fetch(url);
    stats.affected('auth_fallback_no_secret', 'machine-a');
    stats.affected('auth_fallback_no_secret', 'machine-b');
    server.close();

    const summary = await stats.summary(24);
    assert.equal(summary.totals.requests, 2);
    assert.equal(summary.totals.status_401, 2);
    assert.deepEqual(summary.affected, [{ reason: 'auth_fallback_no_secret', installs: 2, times: 3 }]);
    assert.equal(summary.latency_ms.p50, 50);
  });

  test('percentil por tramos', () => {
    const totals = { latency_le_50: 90, latency_le_500: 9, latency_le_inf: 1 };
    assert.deepEqual([0.5, 0.95, 0.995].map((p) => stats.percentile(totals, p)), [50, 500, null]);
    assert.equal(stats.percentile({}, 0.5), null);
  });
}
