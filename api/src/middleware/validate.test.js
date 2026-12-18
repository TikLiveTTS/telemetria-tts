'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

process.env.POSTGRES_URL ||= 'postgres://unused';
process.env.ADMIN_USER ||= 'admin';
process.env.ADMIN_PASSWORD ||= 'admin-password';
process.env.SESSION_SECRET ||= '0123456789abcdef0123456789abcdef';
process.env.INGEST_TOKEN ||= 'test-token';

const { parseBatch } = require('./validate');

const propsAfterParse = (props) => parseBatch({
  machine_id: 'machine1',
  session_id: '11111111-1111-4111-8111-111111111111',
  events: [{ connector: 'tts', name: 'spoken', props }],
}).payload.events[0].props;

test('descarta un count que no sea un entero entre 0 y 100000', () => {
  for (const count of ['abc', '5', -1, 1.5, 100001, null, {}]) {
    assert.deepEqual(propsAfterParse({ count, lang: 'es' }), { lang: 'es' }, String(count));
  }
  assert.deepEqual(propsAfterParse({ count: 500 }), { count: 500 });
});
