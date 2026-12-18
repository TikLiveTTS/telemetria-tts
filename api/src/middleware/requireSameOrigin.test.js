'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { requireSameOrigin } = require('./requireSameOrigin');

function run(headers) {
  const get = (h) => headers[h.toLowerCase()];
  return new Promise((resolve) => {
    const res = { status(code) { this.code = code; return this; }, json() { resolve(this.code); } };
    requireSameOrigin({ get }, res, () => resolve('next'));
  });
}

test('pasa sin cabeceras de navegador, del mismo origen o directo (none)', async () => {
  assert.equal(await run({}), 'next');
  assert.equal(await run({ host: 'panel.example.com', origin: 'https://panel.example.com', 'sec-fetch-site': 'same-origin' }), 'next');
  assert.equal(await run({ 'sec-fetch-site': 'none' }), 'next');
});

test('rechaza peticiones de otro origen o de otro sitio', async () => {
  assert.equal(await run({ host: 'panel.example.com', origin: 'https://evil.example.net' }), 403);
  assert.equal(await run({ host: 'panel.example.com', 'sec-fetch-site': 'cross-site' }), 403);
  assert.equal(await run({ host: 'panel.example.com', 'sec-fetch-site': 'same-site' }), 403, 'un subdominio hermano tampoco');
  assert.equal(await run({ host: 'panel.example.com', origin: 'no-es-una-url' }), 403);
});
