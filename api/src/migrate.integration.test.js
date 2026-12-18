'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

if (!process.env.TEST_DATABASE_URL) {
  test('control de migraciones (requiere TEST_DATABASE_URL)', { skip: 'TEST_DATABASE_URL no definido' }, () => {});
} else {
  process.env.POSTGRES_URL = process.env.TEST_DATABASE_URL;
  process.env.ADMIN_USER ||= 'admin';
  process.env.ADMIN_PASSWORD ||= 'admin-password';
  process.env.SESSION_SECRET ||= '0123456789abcdef0123456789abcdef';
  process.env.INGEST_TOKEN ||= 'integration-token';

  const { migrate, migrateOnBoot, state } = require('../db/migrate');
  const { pool } = require('./db');

  test.after(() => pool.end());

  test('con datos y pendientes, el arranque se niega y no aplica nada', async () => {
    await migrate();
    // Se simula una pendiente quitando la anotacion de una migracion repetible.
    const file = '013_hidden_versions.sql';
    await pool.query('DELETE FROM schema_migrations WHERE filename = $1', [file]);
    await assert.rejects(migrateOnBoot({ allow: false }), /sin aplicar \(013_hidden_versions\.sql\)/);
    assert.deepEqual((await state()).pending, [file]);
    await migrateOnBoot({ allow: true });
    assert.deepEqual((await state()).pending, []);
  });
}
