'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

if (!process.env.TEST_DATABASE_URL) {
  test('credencial de ingesta contra Postgres (requiere TEST_DATABASE_URL)', { skip: 'TEST_DATABASE_URL no definido' }, () => {});
} else {
  process.env.POSTGRES_URL = process.env.TEST_DATABASE_URL;
  process.env.ADMIN_USER ||= 'admin';
  process.env.ADMIN_PASSWORD ||= 'admin-password';
  process.env.SESSION_SECRET ||= '0123456789abcdef0123456789abcdef';
  process.env.INGEST_TOKEN ||= 'integration-token';

  const { migrate } = require('../db/migrate');
  const { pool } = require('./db');
  const { registerIngestSecret, resetIngestSecret } = require('./ingest-credential');

  const A = 'a'.repeat(64);
  const B = 'b'.repeat(64);
  const clean = () => pool.query(`DELETE FROM installs WHERE machine_id LIKE 'cred\\_%'`);
  const secretOf = async (id) => (await pool.query('SELECT ingest_secret FROM installs WHERE machine_id = $1', [id])).rows[0].ingest_secret;

  test('registro idempotente, mismatch sin sobrescribir, carrera y reset administrativo', async (t) => {
    await migrate();
    await clean();
    try {
      await t.test('instalacion nueva: registra y es idempotente con el mismo secreto', async () => {
        assert.equal(await registerIngestSecret('cred_nueva', A, 'usr_n1'), 'registered');
        assert.equal(await registerIngestSecret('cred_nueva', A, 'usr_n2'), 'already_registered');
        assert.equal(await secretOf('cred_nueva'), A);
      });

      await t.test('otro secreto con el mismo machine_id: mismatch y el original queda intacto', async () => {
        assert.equal(await registerIngestSecret('cred_nueva', B, 'usr_n3'), 'mismatch');
        assert.equal(await secretOf('cred_nueva'), A);
      });

      await t.test('instalacion antigua sin secreto conserva su user_id y cuenta al registrarse', async () => {
        await pool.query(`INSERT INTO installs (machine_id, user_id, account_id) VALUES ('cred_vieja', 'usr_viejo', gen_random_uuid())`);
        const before = (await pool.query(`SELECT user_id, account_id FROM installs WHERE machine_id = 'cred_vieja'`)).rows[0];
        assert.equal(await registerIngestSecret('cred_vieja', A, 'usr_otro'), 'registered');
        const after = (await pool.query(`SELECT user_id, account_id FROM installs WHERE machine_id = 'cred_vieja'`)).rows[0];
        assert.deepEqual(after, before);
      });

      await t.test('dos registros simultaneos con secretos distintos: un ganador y un mismatch', async () => {
        const results = await Promise.all([
          registerIngestSecret('cred_carrera', A, 'usr_c1'),
          registerIngestSecret('cred_carrera', B, 'usr_c2'),
        ]);
        assert.deepEqual([...results].sort(), ['mismatch', 'registered']);
        const winner = results[0] === 'registered' ? A : B;
        assert.equal(await secretOf('cred_carrera'), winner);
      });

      await t.test('dos registros simultaneos con el mismo secreto: ambos validos', async () => {
        const results = await Promise.all(Array.from({ length: 5 }, (_, i) => registerIngestSecret('cred_misma', A, `usr_m${i}`)));
        assert.equal(results.filter((r) => r === 'registered').length, 1);
        assert.ok(results.every((r) => r === 'registered' || r === 'already_registered'));
      });

      await t.test('reset administrativo borra solo esa fila y permite el registro nuevo', async () => {
        assert.equal(await resetIngestSecret('cred_nueva'), true);
        assert.equal(await resetIngestSecret('cred_nueva'), false, 'sin secreto: nada que borrar');
        assert.equal(await resetIngestSecret('cred_inexistente'), false);
        assert.equal(await secretOf('cred_misma'), A, 'otras instalaciones intactas');
        assert.equal(await registerIngestSecret('cred_nueva', B, 'usr_x'), 'registered');
        assert.equal(await secretOf('cred_nueva'), B);
      });
    } finally {
      await clean();
    }
  });

  test('HTTP: el token y el machine_id no bastan para sobrescribir; el reset exige sesion del panel', async () => {
    const express = require('express');
    const cookieParser = require('cookie-parser');
    const { requireAuth } = require('./middleware/requireAuth');
    const { requireIngestToken } = require('./middleware/requireIngestToken');
    const { issueCookie } = require('./auth');
    const { registerHandler } = require('./ingest');
    const dashboardRoutes = require('./routes/dashboard');

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.post('/test-login', (req, res) => { issueCookie(res); res.json({ ok: true }); });
    app.post('/api/ingest/register', requireIngestToken, registerHandler);
    app.use('/api/dashboard', requireAuth, dashboardRoutes);
    const server = await new Promise((resolve) => { const l = app.listen(0, '127.0.0.1', () => resolve(l)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const register = (secret, token = 'integration-token') => fetch(`${base}/api/ingest/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ingest-Token': token },
      body: JSON.stringify({ machine_id: 'cred_http', secret }),
    });
    const reset = (headers = {}) => fetch(`${base}/api/dashboard/installs/cred_http/reset-ingest-secret`, { method: 'POST', headers });

    await clean();
    try {
      assert.equal((await register(A)).status, 200);
      const same = await register(A);
      assert.deepEqual([same.status, (await same.json()).status], [200, 'already_registered']);

      const other = await register(B);
      assert.deepEqual([other.status, (await other.json()).status], [409, 'mismatch']);
      assert.equal(await secretOf('cred_http'), A, 'el token compartido no sobrescribe');
      assert.equal((await register(B, 'token-falso')).status, 401);

      assert.equal((await reset()).status, 401, 'reset sin sesion del panel');
      assert.equal((await reset({ 'X-Ingest-Token': 'integration-token' })).status, 401, 'el token compartido no resetea');
      assert.equal(await secretOf('cred_http'), A);

      const cookie = (await fetch(`${base}/test-login`, { method: 'POST' })).headers.get('set-cookie').split(';')[0];
      assert.equal((await reset({ cookie, Origin: 'https://evil.example.net' })).status, 403, 'otro origen aunque lleve la cookie');
      assert.equal((await reset({ cookie, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
      assert.equal(await secretOf('cred_http'), A, 'el CSRF no resetea');

      const lines = [];
      const warn = console.warn;
      console.warn = (...args) => { lines.push(args.join(' ')); };
      let first;
      try { first = await reset({ cookie }); await reset({ cookie }); } finally { console.warn = warn; }
      assert.equal(first.status, 200);
      const audit = lines.filter((l) => l.startsWith('[audit]')).map((l) => JSON.parse(l.slice(8)));
      assert.deepEqual(audit.map((a) => [a.event, a.result, a.machine_id, a.actor]), [
        ['ingest_secret_reset', 'reset', 'cred_http', 'admin'],
        ['ingest_secret_reset', 'sin_secreto', 'cred_http', 'admin'],
      ]);
      assert.ok(audit[0].at && 'ip' in audit[0]);
      assert.ok(!lines.join('\n').includes(A) && !lines.join('\n').includes(B), 'el log no contiene secretos');

      assert.equal((await register(B)).status, 200, 'tras el reset la instalacion registra su secreto');
      assert.equal(await secretOf('cred_http'), B);
    } finally {
      await clean();
      server.close();
    }
  });

  test.after(() => pool.end());
}
