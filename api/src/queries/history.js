'use strict';

// Historial en el tiempo: mapa de instalaciones, estados de las sesiones y
// fallas al hablar con servicio-cuentas.

const { query } = require('../db');
const config = require('../config');
const { currentTz } = require('../request-tz');

const IDLE_MS = config.liveIdleMin * 60 * 1000;
const DAY_SQL = (column, tzParam) => `to_char(${column} AT TIME ZONE ${tzParam}, 'YYYY-MM-DD')`;

// Eventos que cuentan para saber si una sesion estaba en live. app.live no se
// guarda, asi que el pasado se reconstruye con conexiones y actividad.
const ACTIVITY = [
  'tts.spoken', 'tts.skipped', 'tts.rate_limited',
  'music.request', 'music.skip', 'soundpad.triggered', 'moderation.message_filtered',
];
const STATE_EVENTS = ['platforms.connected', 'platforms.disconnected', 'app.live_stopped', ...ACTIVITY];

// Tramos [desde, hasta, 'live' | 'idle'] en ms mientras hubo plataforma
// conectada; el resto de la sesion es "solo app abierta". 'idle' = conectada
// sin senal en LIVE_IDLE_MIN minutos (se olvido de desconectar).
function connectedSpans(events, sessionEnd, idleMs = IDLE_MS) {
  // Las versiones que mandan live_stopped saben cuando se fue el ULTIMO canal;
  // en las viejas solo queda el disconnected de cada plataforma.
  const hasStop = events.some((e) => e.name === 'app.live_stopped');
  const stopName = hasStop ? 'app.live_stopped' : 'platforms.disconnected';
  const spans = [];
  const add = (from, to, state) => {
    if (to <= from) return;
    const last = spans[spans.length - 1];
    if (last && last[2] === state && last[1] === from) last[1] = to;
    else spans.push([from, to, state]);
  };
  let signal = null; // ultima senal estando conectada; null = desconectada
  const closeAt = (at) => {
    if (signal === null) return;
    add(signal, Math.min(at, signal + idleMs), 'live');
    add(signal + idleMs, at, 'idle');
  };

  for (const { name, ts } of events) {
    const isSignal = name === 'platforms.connected' || (signal !== null && ACTIVITY.includes(name));
    if (isSignal) {
      closeAt(ts);
      signal = ts;
    } else if (name === stopName) {
      closeAt(ts);
      signal = null;
    }
  }
  closeAt(sessionEnd);
  return spans;
}

// Sesiones abiertas en los ultimos `days` dias, con sus tramos conectados. Las
// que no tienen ubicacion tambien cuentan, aunque no se puedan dibujar.
// ponytail: tope de 100k sesiones y estados calculados en memoria; agregar en
// la base si el panel empieza a tardar.
async function geoHistory(days = 2) {
  const { rows: sessions } = await query(
    `SELECT session_id, machine_id, lat, lon, city, country, country_code,
            started_at AS start, COALESCE(ended_at, received_at) AS end
       FROM sessions
      WHERE COALESCE(ended_at, received_at) > NOW() - make_interval(days => $1::int)
      ORDER BY started_at DESC
      LIMIT 100000`,
    [days]
  );
  const { rows: events } = await query(
    `SELECT e.session_id, e.connector || '.' || e.name AS name, e.ts
       FROM events e JOIN sessions s ON s.session_id = e.session_id
      WHERE COALESCE(s.ended_at, s.received_at) > NOW() - make_interval(days => $1::int)
        AND e.connector || '.' || e.name = ANY($2::text[])
      ORDER BY e.session_id, e.ts`,
    [days, STATE_EVENTS]
  );

  const bySession = new Map();
  for (const e of events) {
    if (!bySession.has(e.session_id)) bySession.set(e.session_id, []);
    bySession.get(e.session_id).push({ name: e.name, ts: e.ts.getTime() });
  }
  return sessions.map(({ session_id, ...s }) => ({
    ...s,
    spans: connectedSpans(bySession.get(session_id) || [], new Date(s.end).getTime()),
  }));
}

// Una fila por instalacion con el dia en que aparecio, en la ultima ubicacion
// conocida. El mapa filtra en el navegador.
async function installTimeline() {
  const { rows } = await query(
    `SELECT machine_id, lat, lon, city, country, country_code, app_version, os_platform,
            ${DAY_SQL('first_seen_at', '$1')} AS day
       FROM installs
      WHERE machine_id NOT LIKE 'manual:%'
      ORDER BY first_seen_at`,
    [currentTz()]
  );
  return rows;
}

// Detalle de las fallas contra servicio-cuentas: una fila por instalacion, dia,
// causa y origen, para que el panel cuente instalaciones distintas.
async function authFailureDetail(days) {
  const { rows } = await query(
    `SELECT ${DAY_SQL('e.ts', '$2')} AS day, e.machine_id,
            COALESCE(e.props->>'causa', 'desconocido') AS causa,
            e.props->>'origen' AS origen, e.app_version, s.country_code,
            COUNT(*)::int AS eventos
       FROM events e LEFT JOIN sessions s ON s.session_id = e.session_id
      WHERE e.connector = 'auth' AND e.name = 'servicio_no_disponible'
        AND e.ts > NOW() - make_interval(days => $1::int)
      GROUP BY 1, 2, 3, 4, 5, 6
      ORDER BY 1`,
    [days, currentTz()]
  );
  return rows;
}

module.exports = { connectedSpans, geoHistory, installTimeline, authFailureDetail };
