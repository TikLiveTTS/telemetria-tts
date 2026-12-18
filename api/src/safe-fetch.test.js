'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { safeFetch } = require('./safe-fetch');

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
const reply = (status, location) => ({ status, headers: new Map(location ? [['location', location]] : []) });

test('rechaza http y destinos internos sin llegar a pedirlos', async () => {
  const request = async () => assert.fail('no debia pedirse');
  const internal = ['127.0.0.1', '10.0.0.5', '169.254.169.254', '192.168.1.1', '[::1]', '[::ffff:127.0.0.1]', '[fd00::1]'];
  await assert.rejects(safeFetch('http://example.com/a.png', {}, { request, lookup: publicDns }), /https/);
  for (const host of internal) {
    await assert.rejects(safeFetch(`https://${host}/`, {}, { request }), /no publico/, host);
  }
  const rebound = async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }];
  await assert.rejects(safeFetch('https://example.com/', {}, { request, lookup: rebound }), /no publico/);
});

test('comprueba cada redirección y no sigue una hacia la red interna', async () => {
  const seen = [];
  const request = async (url) => {
    seen.push(url);
    return url.endsWith('/a') ? reply(302, '/b') : reply(302, 'https://127.0.0.1/secreto');
  };
  await assert.rejects(safeFetch('https://example.com/a', {}, { request, lookup: publicDns }), /no publico/);
  assert.deepEqual(seen, ['https://example.com/a', 'https://example.com/b']);
});

test('devuelve la respuesta final de un destino público', async () => {
  const res = await safeFetch('https://example.com/', {}, { request: async () => reply(200), lookup: publicDns });
  assert.equal(res.status, 200);
});
