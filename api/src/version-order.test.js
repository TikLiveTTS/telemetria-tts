'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('ordena versiones con canal: estable > beta > alpha del mismo número', async () => {
  const { newestFirst } = await import('../web/js/version-order.mjs');
  const versions = ['1.13.0', '1.13.1-alpha.4', '1.9.0', '1.13.1', '1.13.1-beta.1', '1.10.0', '1.13.1-alpha.10'];
  assert.deepEqual(versions.sort(newestFirst), [
    '1.13.1', '1.13.1-beta.1', '1.13.1-alpha.10', '1.13.1-alpha.4', '1.13.0', '1.10.0', '1.9.0',
  ]);
});
