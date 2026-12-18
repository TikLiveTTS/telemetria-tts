'use strict';

// Runner de migraciones idempotente. Cada archivo .sql de migrations/ se aplica
// una sola vez y queda anotado en schema_migrations.
//
// Al arrancar la API solo se aplican sobre una base VACIA. Sobre una base con
// datos, si hay pendientes la API no arranca: se aplican a proposito con
//   node db/migrate.js --status    (lista pendientes, no escribe)
//   node db/migrate.js --apply

const fs = require('fs');
const path = require('path');
const { pool } = require('../src/db');

const DIR = path.join(__dirname, 'migrations');

async function state() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const { rows } = await pool.query('SELECT filename FROM schema_migrations');
  const applied = new Set(rows.map((r) => r.filename));

  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
  return { fresh: applied.size === 0, pending: files.filter((f) => !applied.has(f)) };
}

async function migrate() {
  const { pending } = await state();
  let ran = 0;

  for (const file of pending) {
    const sql = fs.readFileSync(path.join(DIR, file), 'utf8');
    const client = await pool.connect();
    try {
      // Cada migracion es atomica: o entra entera, o no entra.
      await client.query('BEGIN');
      // Mejor fallar que dejar la ingesta esperando detras de un bloqueo.
      await client.query("SET LOCAL lock_timeout = '10s'");
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
      await client.query('COMMIT');
      console.log(`[migrate] aplicada ${file}`);
      ran++;
    } catch (err) {
      await client.query('ROLLBACK');
      throw new Error(`migracion ${file} fallo: ${err.message}`);
    } finally {
      client.release();
    }
  }

  console.log(ran === 0 ? '[migrate] sin cambios' : `[migrate] ${ran} migracion(es) aplicadas`);
}

async function migrateOnBoot({ allow = process.env.AUTO_MIGRATE === 'true' } = {}) {
  const { fresh, pending } = await state();
  if (pending.length && !fresh && !allow) {
    throw new Error(`hay ${pending.length} migracion(es) sin aplicar (${pending.join(', ')}). `
      + 'Haz una copia de la base y ejecuta: node db/migrate.js --apply');
  }
  await migrate();
}

async function main() {
  const { pending } = await state();
  if (process.argv.includes('--apply')) await migrate();
  else console.log(pending.length ? `Pendientes:\n  ${pending.join('\n  ')}` : 'Sin pendientes');
}

if (require.main === module) {
  main().catch((err) => { console.error(err.message); process.exitCode = 1; }).finally(() => pool.end());
}

module.exports = { migrate, migrateOnBoot, state };
