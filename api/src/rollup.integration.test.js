'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

if (!process.env.TEST_DATABASE_URL) {
  test('integración del rollup (requiere TEST_DATABASE_URL)', { skip: 'TEST_DATABASE_URL no definido' }, () => {});
} else {
  process.env.POSTGRES_URL = process.env.TEST_DATABASE_URL;
  process.env.ADMIN_USER ||= 'admin';
  process.env.ADMIN_PASSWORD ||= 'admin-password';
  process.env.SESSION_SECRET ||= '0123456789abcdef0123456789abcdef';
  process.env.INGEST_TOKEN ||= 'integration-token';

  const { migrate } = require('../db/migrate');
  const { pool } = require('./db');
  const { runRollup } = require('./jobs');
  const history = require('../tools/rebuild-history');

  const TZ = process.env.TZ_DISPLAY || 'America/Guayaquil';
  const NAME = 'rollup_prueba';

  // `total` eventos repartidos a lo largo del dia local de hace `daysAgo` dias.
  const seedDay = (daysAgo, total, props = '{}') => pool.query(
    `INSERT INTO events (machine_id, connector, name, props, ts)
     SELECT 'rollup_m1', 'tts', $1, $4::jsonb,
            (((NOW() AT TIME ZONE $2)::date - $3::int)::timestamp + (g * INTERVAL '14 minutes')) AT TIME ZONE $2
       FROM generate_series(1, $5::int) g`,
    [NAME, TZ, daysAgo, props, total]
  );
  const counts = async () => (await pool.query(
    'SELECT count::int FROM feature_daily WHERE name = $1 ORDER BY day', [NAME]
  )).rows.map((r) => r.count);
  const clean = async () => {
    await pool.query('DELETE FROM events WHERE name = $1', [NAME]);
    await pool.query('DELETE FROM feature_daily WHERE name = $1', [NAME]);
  };

  test.before(async () => { await migrate(); });
  test.after(async () => { await clean(); await pool.end(); });

  test('el rollup horario no recorta un día que ya estaba completo', async () => {
    await clean();
    await seedDay(3, 100);
    await runRollup(90);
    await runRollup(3);
    assert.deepEqual(await counts(), [100]);
  });

  test('un count no numérico o desmesurado no detiene ni infla el rollup', async () => {
    await clean();
    await seedDay(1, 1, '{"count":"abc"}');
    await seedDay(1, 1, '{"count":-5}');
    await seedDay(1, 1, '{"count":1e30}');
    await seedDay(1, 1, '{"count":7}');
    await runRollup(3);
    assert.deepEqual(await counts(), [1 + 0 + 100000 + 7]);
  });

  test('la reconstrucción en seco no escribe; al aplicarla corrige sin borrar crudos', async () => {
    await clean();
    await seedDay(40, 50);
    await seedDay(2, 10);
    await pool.query(
      `INSERT INTO feature_daily (day, connector, name, users, count)
       VALUES ((NOW() AT TIME ZONE $1)::date - 40, 'tts', $2, 1, 3)`, [TZ, NAME]
    );

    const report = await history.rebuild({ apply: false });
    assert.ok(report.differences.some((d) => d.name === NAME && d.current === 3 && d.recalculated === 50));
    assert.deepEqual(await counts(), [3]);

    await history.rebuild({ apply: true });
    assert.deepEqual(await counts(), [50, 10]);
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM events WHERE name = $1', [NAME]);
    assert.equal(rows[0].n, 60);
  });
}
