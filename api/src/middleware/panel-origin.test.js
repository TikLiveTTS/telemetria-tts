'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

function stub(file, exports) {
  const id = path.join(__dirname, '..', file);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub('config.js', { tzDisplay: 'America/Guayaquil', liveIdleMin: 30, avatarDir: '.', blockedWordsK: 3, retentionDays: 365, maxEventsPerBatch: 50 });
stub('db.js', { query: async () => ({ rows: [], rowCount: 0 }), pool: { query: async () => ({ rows: [], rowCount: 0 }) } });

test('las escrituras del panel desde otro origen se rechazan en todas las rutas', async (t) => {
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/creators', require('../routes/creators'));
  app.use('/dashboard', require('../routes/dashboard'));
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const writes = [
    ['POST', '/dashboard/maintenance/purge'], ['POST', '/dashboard/versions/hidden'],
    ['POST', '/creators/bulk'], ['PATCH', '/creators/1'],
  ];
  for (const [method, url] of writes) {
    const res = await fetch(base + url, { method, headers: { 'Sec-Fetch-Site': 'same-site' } });
    assert.equal(res.status, 403, `${method} ${url}`);
  }
  assert.notEqual((await fetch(`${base}/dashboard/versions/catalog`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
});
