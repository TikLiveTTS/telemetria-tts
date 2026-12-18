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
  const { registerIngestSecret, listRecoveryGrants, issueRecoveryGrant, cancelRecoveryGrant, recoverIngestSecret } = require('./ingest-credential');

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

      await t.test('emitir un codigo no libera el secreto vigente', async () => {
        assert.ok(await issueRecoveryGrant('cred_nueva'));
        const pending = await listRecoveryGrants();
        assert.deepEqual(Object.keys(pending.find((g) => g.machine_id === 'cred_nueva')), ['machine_id', 'expires_at']);
        assert.equal(await registerIngestSecret('cred_nueva', B, 'usr_x'), 'mismatch');
        assert.equal(await secretOf('cred_nueva'), A);
      });

      await t.test('codigo erroneo, de otra instalacion, anulado, sustituido o caducado: no cambia nada', async () => {
        const first = await issueRecoveryGrant('cred_nueva');
        const second = await issueRecoveryGrant('cred_nueva');
        assert.equal(await recoverIngestSecret('cred_nueva', 'f'.repeat(32), B), false);
        assert.equal(await recoverIngestSecret('cred_misma', second.code, B), false);
        assert.equal(await recoverIngestSecret('cred_nueva', first.code, B), false);
        assert.equal(await cancelRecoveryGrant('cred_nueva'), true);
        assert.equal(await recoverIngestSecret('cred_nueva', second.code, B), false);
        const third = await issueRecoveryGrant('cred_nueva');
        await pool.query(`UPDATE ingest_recovery_grants SET expires_at = NOW() - INTERVAL '1 second'`);
        assert.equal(await recoverIngestSecret('cred_nueva', third.code, B), false);
        assert.equal(await secretOf('cred_nueva'), A);
        assert.equal(await issueRecoveryGrant('cred_inexistente'), null);
      });

      await t.test('un solo uso: de varios intentos simultaneos gana uno', async () => {
        const { code } = await issueRecoveryGrant('cred_nueva');
        const secrets = ['1', '2', '3', '4', '5'].map((c) => c.repeat(64));
        const results = await Promise.all(secrets.map((s) => recoverIngestSecret('cred_nueva', code, s)));
        assert.equal(results.filter(Boolean).length, 1);
        assert.equal(await secretOf('cred_nueva'), secrets[results.indexOf(true)]);
        assert.equal(await recoverIngestSecret('cred_nueva', code, B), false);
      });
    } finally {
      await clean();
    }
  });

  test('HTTP: el token y el machine_id no bastan para sobrescribir; el codigo exige sesion del panel', async () => {
    const express = require('express');
    const cookieParser = require('cookie-parser');
    const { requireAuth } = require('./middleware/requireAuth');
    const { requireIngestToken } = require('./middleware/requireIngestToken');
    const { issueCookie } = require('./auth');
    const { registerHandler, recoverHandler } = require('./ingest');
    const dashboardRoutes = require('./routes/dashboard');

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.post('/test-login', (req, res) => { issueCookie(res); res.json({ ok: true }); });
    app.post('/api/ingest/register', requireIngestToken, registerHandler);
    app.post('/api/ingest/recover', requireIngestToken, recoverHandler);
    app.use('/api/dashboard', requireAuth, dashboardRoutes);
    const server = await new Promise((resolve) => { const l = app.listen(0, '127.0.0.1', () => resolve(l)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const register = (secret, token = 'integration-token') => fetch(`${base}/api/ingest/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ingest-Token': token },
      body: JSON.stringify({ machine_id: 'cred_http', secret }),
    });
    const grant = (headers = {}) => fetch(`${base}/api/dashboard/installs/cred_http/recovery-grant`, { method: 'POST', headers });
    const recover = (code, secret) => fetch(`${base}/api/ingest/recover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ingest-Token': 'integration-token' },
      body: JSON.stringify({ machine_id: 'cred_http', code, secret }),
    });

    await clean();
    try {
      assert.equal((await register(A)).status, 200);
      const same = await register(A);
      assert.deepEqual([same.status, (await same.json()).status], [200, 'already_registered']);

      const other = await register(B);
      assert.deepEqual([other.status, (await other.json()).status], [409, 'mismatch']);
      assert.equal(await secretOf('cred_http'), A, 'el token compartido no sobrescribe');
      assert.equal((await register(B, 'token-falso')).status, 401);

      assert.equal((await grant()).status, 401, 'sin sesion del panel');
      assert.equal((await grant({ 'X-Ingest-Token': 'integration-token' })).status, 401);

      const cookie = (await fetch(`${base}/test-login`, { method: 'POST' })).headers.get('set-cookie').split(';')[0];
      assert.equal((await grant({ cookie, Origin: 'https://evil.example.net' })).status, 403);
      assert.equal((await grant({ cookie, 'Sec-Fetch-Site': 'cross-site' })).status, 403);

      const lines = [];
      const warn = console.warn;
      console.warn = (...args) => { lines.push(args.join(' ')); };
      let issued;
      try { issued = await (await grant({ cookie })).json(); } finally { console.warn = warn; }
      assert.match(issued.code, /^[0-9a-f]{32}$/);
      assert.ok(!lines.join(' ').includes(issued.code), 'el log no contiene el codigo');

      assert.equal((await recover('corto', B)).status, 400);
      assert.equal((await recover('f'.repeat(32), B)).status, 403);
      const ok = await recover(issued.code, B);
      assert.deepEqual([ok.status, (await ok.json()).status], [200, 'recovered']);
      assert.equal((await recover(issued.code, A)).status, 403, 'ya usado');
      assert.equal(await secretOf('cred_http'), B);
      assert.equal((await (await register(B)).json()).status, 'already_registered', 'reintento tras respuesta perdida');
    } finally {
      await clean();
      server.close();
    }
  });

  test.after(() => pool.end());
}
