'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

process.env.POSTGRES_URL ||= 'postgres://unused';
process.env.ADMIN_USER ||= 'admin';
process.env.ADMIN_PASSWORD ||= 'admin-password';
process.env.SESSION_SECRET ||= '0123456789abcdef0123456789abcdef';
process.env.INGEST_TOKEN ||= 'test-token';

const { geoFromIp, truncateIp } = require('./geo');

test('trunca IPv4 a /24 e IPv6 a /48, también comprimida', () => {
  assert.equal(truncateIp('203.0.113.77'), '203.0.113.0');
  assert.equal(truncateIp('::ffff:203.0.113.77'), '203.0.113.0');
  assert.equal(truncateIp('2001:db8:abcd:12:1:2:3:4'), '2001:db8:abcd::');
  assert.equal(truncateIp('2001:db8::1'), '2001:db8:0::');
  assert.equal(truncateIp('no-es-ip'), null);
});

test('al proveedor va por HTTPS solo la red, y las coordenadas vuelven redondeadas', async (t) => {
  const real = global.fetch;
  t.after(() => { global.fetch = real; });
  const urls = [];
  global.fetch = async (url) => {
    urls.push(url);
    return { status: 200, json: async () => ({ success: true, country: 'Ecuador', country_code: 'EC', city: 'Guayaquil', latitude: -2.19616, longitude: -79.88621 }) };
  };
  const geo = await geoFromIp('198.51.100.23');
  await geoFromIp('198.51.100.99');
  assert.equal(urls.length, 1, 'misma red, una sola consulta');
  assert.match(urls[0], /^https:\/\/ipwho\.is\/198\.51\.100\.0\?/);
  assert.deepEqual([geo.lat, geo.lon], [-2.2, -79.9]);
  assert.equal((await geoFromIp('192.168.1.5')).country, null);
});
