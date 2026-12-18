'use strict';

// Recalcula feature_daily desde los eventos crudos. Solo lee `events`.
//   node tools/rebuild-history.js          informe de diferencias, no escribe
//   node tools/rebuild-history.js --apply  copia la tabla y la recalcula
// Requiere la migracion 017.

const { pool } = require('../src/db');
const config = require('../src/config');

// Primer dia con todos sus eventos. La purga por retencion borra a mitad de dia,
// asi que el dia del borde no se toca: recalcularlo lo recortaria.
async function daysBackToRebuild() {
  const { rows } = await pool.query(
    `SELECT (NOW() AT TIME ZONE $1)::date - (MIN(ts) AT TIME ZONE $1)::date AS days FROM events`,
    [config.tzDisplay]
  );
  return rows[0].days === null ? null : Math.min(rows[0].days, config.retentionDays - 2);
}

async function differences(daysBack) {
  const { rows } = await pool.query(
    `WITH raw AS (
       SELECT (ts AT TIME ZONE $1)::date AS day, connector, name,
              SUM(CASE WHEN jsonb_typeof(props->'count') = 'number'
                       THEN LEAST(GREATEST((props->>'count')::numeric, 0), 100000)
                       ELSE 1 END)::bigint AS recalculated
         FROM events
        WHERE ts >= (((NOW() AT TIME ZONE $1)::date - $2::int)::timestamp) AT TIME ZONE $1
        GROUP BY 1, 2, 3
     )
     SELECT to_char(raw.day, 'YYYY-MM-DD') AS day, connector, name,
            COALESCE(f.count, 0)::int AS current, raw.recalculated::int AS recalculated
       FROM raw LEFT JOIN feature_daily f USING (day, connector, name)
      WHERE f.count IS DISTINCT FROM raw.recalculated
      ORDER BY 1, 2, 3`,
    [config.tzDisplay, daysBack]
  );
  return rows;
}

async function backup() {
  const table = `feature_daily_backup_${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
  await pool.query(`CREATE TABLE ${table} AS TABLE feature_daily`);
  return table;
}

async function rebuild({ apply }) {
  const daysBack = await daysBackToRebuild();
  if (daysBack === null) return { daysBack, differences: [], backupTable: null };

  const found = await differences(daysBack);
  if (!apply) return { daysBack, differences: found, backupTable: null };

  const backupTable = await backup();
  await pool.query('SELECT rebuild_feature_daily($1, $2)', [daysBack, config.tzDisplay]);
  return { daysBack, differences: found, backupTable };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const report = await rebuild({ apply });
  console.table(report.differences.slice(-50));
  console.log(`${report.differences.length} fila(s) distintas en ${report.daysBack} dias.`);
  console.log(apply ? `Aplicado. Copia previa: ${report.backupTable}` : 'En seco: no se escribio nada. Usa --apply.');
}

if (require.main === module) {
  main().catch((err) => { console.error(err.message); process.exitCode = 1; }).finally(() => pool.end());
}

module.exports = { rebuild };
