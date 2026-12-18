import { api, state } from '../api.js';
import { el, num, skeleton, PLATFORM_LABELS } from '../format.js';

const NOT_INSTRUMENTED = 'sin instrumentación';
let renderId = 0;

const orDash = (value, format = num) => (value === null || value === undefined ? '—' : format(value));
const percent = (part, whole) => (whole ? `${Math.round((100 * part) / whole)}%` : '—');

function table(caption, headers, rows) {
  return el('div', { class: 'table-wrap' },
    el('table', { 'aria-label': caption },
      el('thead', {}, el('tr', {}, ...headers.map((h, i) => el('th', { class: i ? 'right' : '', text: h })))),
      el('tbody', {}, rows.length
        ? rows.map((cells) => el('tr', {}, ...cells.map((c, i) => el('td', { class: i ? 'right' : '' }, String(c)))))
        : el('tr', {}, el('td', { colspan: headers.length }, el('div', { class: 'empty', text: 'Sin datos en el periodo' }))))));
}

const card = (title, help, ...content) => el('div', { class: 'card', style: 'margin-bottom:var(--s-5)' },
  el('div', { class: 'section-title', text: title }),
  el('div', { class: 'kpi-sub', style: 'margin:0 0 var(--s-3)', text: help }),
  ...content);

function adoptionCard({ active, prev_active: prevActive, prev_complete: comparable, features, multistream }) {
  const change = ({ users, prev_users: before }) => {
    if (!comparable || !prevActive) return '—';
    const points = Math.round((100 * users) / (active || 1) - (100 * before) / prevActive);
    return `${points > 0 ? '+' : ''}${points} pts`;
  };
  return card('Adopción por usuarios únicos',
    `${num(active)} instalaciones activas. Adopción = usuarios únicos de la función / activos. Recurrentes = la usaron en 2 días o más.`,
    table('Adopción', ['Función', 'Usuarios', 'Adopción', 'Vs. anterior', 'Recurrentes', 'Días por usuario', 'Usos', 'Errores'],
      features.map(({ label, data }) => (data
        ? [label, num(data.users), percent(data.users, active), change(data), num(data.recurrent),
          orDash(data.avg_days), num(data.uses), num(data.errors)]
        : [label, NOT_INSTRUMENTED, '—', '—', '—', '—', '—', '—']))),
    el('div', { class: 'kpi-sub', text: `Multistream: ${num(multistream.users)} instalaciones en ${num(multistream.sessions)} sesiones con 2 o más plataformas.` }));
}

function ttsCard({ metrics, versions, failures, saturation_pct: saturation, latency_ms: latency, queue_depth_max: depth }) {
  const latencyText = latency
    ? ['p50', 'p95', 'p99'].map((p) => `${p.toUpperCase()} ${latency[p] === null ? '> 8000' : `≤ ${latency[p]}`} ms`).join(' · ')
    : NOT_INSTRUMENTED;
  return card('Rendimiento del TTS',
    '"spoken" es audio entregado a la app, no confirmado como reproducido. Saturación = desbordes / (entregados + desbordes).',
    el('dl', { class: 'kv', style: 'margin-bottom:var(--s-4)' },
      el('dt', { text: 'Saturación de cola' }), el('dd', { text: saturation === null ? '—' : `${saturation}%` }),
      el('dt', { text: 'Latencia hasta sonar' }), el('dd', { text: latencyText }),
      el('dt', { text: 'Cola máxima' }), el('dd', { text: depth === null ? NOT_INSTRUMENTED : num(depth) })),
    table('Contadores de TTS', ['Evento', 'Total', 'Instalaciones'],
      metrics.map((m) => [m.name, num(m.total), num(m.installs)])),
    table('TTS por versión', ['Versión', 'Instalaciones', 'Entregados', 'Desbordes', 'Errores'],
      versions.map((v) => [v.app_version || '—', num(v.installs), num(v.spoken), num(v.overflow), num(v.errors)])),
    failures.length
      ? table('Fallos de síntesis', ['Causa', 'Veces', 'Instalaciones'], failures.map((f) => [f.cause, num(f.total), num(f.installs)]))
      : null);
}

const platformsCard = ({ rows, causes }) => card('Conexiones a plataformas',
  'Éxito = intentos que terminan conectados. "—" significa que la app todavía no envía ese dato.',
  table('Plataformas', ['Plataforma', 'Instalaciones', 'Conexiones', 'Desconexiones', 'Intentos', 'Éxito', 'Fallos', 'Caídas inesperadas', 'Mediana hasta conectar'],
    rows.map((r) => [PLATFORM_LABELS[r.platform], num(r.installs), num(r.connected), num(r.disconnected),
      orDash(r.attempts), orDash(r.success_pct, (v) => `${v}%`), orDash(r.failed), orDash(r.unexpected),
      orDash(r.median_connect_ms, (v) => `${num(Math.round(v))} ms`)])),
  causes.length
    ? table('Causas de fallo', ['Causa', 'Plataforma', 'Veces'], causes.map((c) => [c.cause || '—', PLATFORM_LABELS[c.platform], num(c.events)]))
    : null);

const updatesCard = ({ stages, causes, targets }) => card('Embudo de actualizaciones',
  'La columna fiable es "Intentos" (únicos por attempt_id); los eventos se repiten en cada arranque.',
  table('Actualizaciones', ['Etapa', 'Intentos', 'Instalaciones', 'Eventos'],
    stages.map((s) => [s.name, num(s.attempts), num(s.installs), num(s.events)])),
  targets.length
    ? table('Por versión de destino', ['Versión', 'Canal', 'Descargas iniciadas', 'Con éxito', 'Fallidos', 'Éxito'],
      targets.map((t) => [t.to_version, t.channel || '—', num(t.started), num(t.succeeded), num(t.failed), percent(t.succeeded, t.started)]))
    : null,
  causes.length ? table('Causas de error', ['Causa', 'Veces'], causes.map((c) => [c.cause, num(c.events)])) : null);

export async function productPage(view) {
  const myId = ++renderId;
  view.append(skeleton(4));
  const data = await api.get(`/api/dashboard/product?days=${state.days}`);
  if (myId !== renderId) return;

  view.replaceChildren(
    el('div', { class: 'page-head' }, el('div', {},
      el('h2', { text: 'Producto' }),
      el('div', { class: 'sub', text: `Últimos ${state.days} días completos, comparados con los ${state.days} anteriores` }))),
    adoptionCard(data.adoption), ttsCard(data.tts), platformsCard(data.platforms), updatesCard(data.updates));
}
