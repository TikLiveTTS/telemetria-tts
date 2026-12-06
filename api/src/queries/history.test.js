'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

process.env.POSTGRES_URL ||= 'postgres://localhost/unused';
process.env.ADMIN_USER ||= 'admin';
process.env.ADMIN_PASSWORD ||= 'admin-password';
process.env.SESSION_SECRET ||= '0123456789abcdef0123456789abcdef';
process.env.INGEST_TOKEN ||= 'integration-token';

const { connectedSpans } = require('./history');

const ev = (name, ts) => ({ name, ts });

test('sin conexión no hay tramos', () => {
  assert.deepEqual(connectedSpans([ev('tts.spoken', 5)], 100, 10), []);
});

test('olvidar desconectar pasa de live a sin actividad', () => {
  const events = [ev('platforms.connected', 0), ev('tts.spoken', 8)];
  assert.deepEqual(connectedSpans(events, 100, 10), [[0, 18, 'live'], [18, 100, 'idle']]);
});

test('live_stopped corta; desconectar una de dos plataformas no', () => {
  const events = [
    ev('platforms.connected', 0), ev('platforms.disconnected', 3), ev('app.live_stopped', 6),
  ];
  assert.deepEqual(connectedSpans(events, 100, 10), [[0, 6, 'live']]);
  assert.deepEqual(connectedSpans(events.slice(0, 2), 100, 10), [[0, 3, 'live']]);
});
