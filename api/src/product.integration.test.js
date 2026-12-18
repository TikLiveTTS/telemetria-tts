'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

if (!process.env.TEST_DATABASE_URL) {
  test('inteligencia de producto (requiere TEST_DATABASE_URL)', { skip: 'TEST_DATABASE_URL no definido' }, () => {});
} else {
  process.env.POSTGRES_URL = process.env.TEST_DATABASE_URL;
  process.env.ADMIN_USER ||= 'admin';
  process.env.ADMIN_PASSWORD ||= 'admin-password';
  process.env.SESSION_SECRET ||= '0123456789abcdef0123456789abcdef';
  process.env.INGEST_TOKEN ||= 'integration-token';

  const { migrate } = require('../db/migrate');
  const { pool } = require('./db');
  const product = require('./queries/product');
  const { runRollup } = require('./jobs');
  const { currentTz, tzMiddleware } = require('./request-tz');

  const TZ = process.env.TZ_DISPLAY || 'America/Guayaquil';
  const reset = () => pool.query('TRUNCATE installs, sessions, events, usage_daily, feature_daily CASCADE');
  // Mediodia local de hace `daysAgo` dias.
  const add = (machine, connector, name, daysAgo, props = {}) => pool.query(
    `INSERT INTO events (machine_id, connector, name, props, app_version, ts)
     VALUES ($1, $2, $3, $4, '1.13.1', (((NOW() AT TIME ZONE $5)::date - $6::int)::timestamp + INTERVAL '12 hours') AT TIME ZONE $5)`,
    [machine, connector, name, JSON.stringify(props), TZ, daysAgo]
  );

  test.before(async () => {
    await migrate();
    await reset();
    // m1 usa TTS dos dias; m2 un dia; m3 activa sin TTS; m4 solo en el periodo anterior; hoy no cuenta.
    await add('m1', 'tts', 'spoken', 1, { count: 90 });
    await add('m1', 'tts', 'spoken', 2, { count: 10 });
    await add('m1', 'tts', 'queue_overflow', 1, { count: 5 });
    await add('m2', 'tts', 'spoken', 3);
    await add('m3', 'platforms', 'connected', 1, { platform: 'tiktok' });
    await add('m4', 'tts', 'spoken', 10);
    await add('m5', 'tts', 'spoken', 0);
    await add('m1', 'tts', 'window', 1, { latency_hist: [0, 0, 9, 1, 'x', 0, 0, 0], queue_depth_max: 12, failed: { timeout: 2, bogus: 9 } });
    await add('m3', 'platforms', 'attempt', 1, { platform: 'kick', attempt_id: 'a1' });
    await add('m3', 'updates', 'available', 1, { attempt_id: 'u1' });
    await add('m3', 'updates', 'available', 2, { attempt_id: 'u1' });
    for (const name of ['download_started', 'first_run_ok']) {
      await add('m3', 'updates', name, 1, { attempt_id: 'u2', to_version: '1.14.0', channel: 'beta' });
    }
    await runRollup(30);
  });
  test.after(async () => { await reset(); await pool.end(); });

  test('adopción por usuarios únicos, sin el día en curso y comparada con el periodo anterior', async () => {
    const data = await product.adoption(7);
    assert.equal(data.active, 3);
    assert.equal(data.prev_active, 1);
    const tts = data.features.find((f) => f.key === 'tts').data;
    assert.deepEqual([tts.users, tts.prev_users, tts.recurrent, tts.uses], [2, 1, 1, 101]);
    assert.equal(data.features.find((f) => f.key === 'alerts').data, null, 'sin instrumentar no es cero');
  });

  test('saturación, latencia y cola del TTS', async () => {
    const data = await product.tts(7);
    assert.equal(data.saturation_pct, 4.7);
    assert.deepEqual(data.latency_ms, { p50: 500, p95: 1000, p99: 1000 });
    assert.equal(data.queue_depth_max, 12);
    assert.deepEqual(data.failures, [{ cause: 'timeout', total: 2, installs: 1 }]);
  });

  test('sin intentos no hay tasa de éxito; las actualizaciones cuentan intentos únicos', async () => {
    const { rows } = await product.platforms(7);
    assert.equal(rows.find((r) => r.platform === 'tiktok').success_pct, null);
    assert.equal(rows.find((r) => r.platform === 'kick').success_pct, 0);
    const { stages } = await product.updates(7);
    const available = stages.find((s) => s.name === 'available');
    assert.deepEqual([available.events, available.attempts], [2, 1]);
    assert.deepEqual((await product.updates(7)).targets, [{ to_version: '1.14.0', channel: 'beta', started: 1, succeeded: 1, failed: 0 }]);
  });

  test('la zona de la petición solo se acepta si existe', async () => {
    const seen = (tz) => new Promise((resolve) => tzMiddleware({ query: { tz } }, {}, () => resolve(currentTz())));
    assert.equal(await seen('Europe/Madrid'), 'Europe/Madrid');
    assert.equal(await seen("x'; DROP TABLE installs;--"), TZ);
  });
}
