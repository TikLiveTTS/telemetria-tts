// "Nuevos": primeras 24 h de cada instalacion nueva, para entender quien no
// vuelve. Datos aparte del resto del panel.

import { api, qs } from '../api.js';
import { el, num, date, skeleton, prettyEvent } from '../format.js';
import { openDrawer, closeDrawer } from '../drawer.js';
import { kpi } from './habits.js';

const PERIODS = [[7, '7 días'], [30, '30 días'], [90, '90 días']];
const STATUSES = [
  ['all', 'Todos'],
  ['observing', 'En observación'],
  ['15', 'Sin volver 15+ días'],
  ['30', 'Sin volver 30+ días'],
  ['60', 'Sin volver 60+ días'],
  ['returned', 'Volvieron'],
];

const filters = { days: 90, status: 'all', never: '' };
let content;
let downloads;
let requestId = 0;

const query = () => qs(filters);
const percent = (part, total) => (total ? Math.round((100 * part) / total) : 0);

function duration(ms) {
  if (ms === null || ms === undefined) return '—';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ${seconds % 60} s`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function segmented(label, options, key) {
  const buttons = options.map(([value, text]) => el('button', {
    type: 'button',
    onclick: () => { filters[key] = value; paint(); load(); },
  }, text));
  const paint = () => buttons.forEach((button, i) => {
    const on = options[i][0] === filters[key];
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', String(on));
  });
  paint();
  return el('div', { class: 'seg', role: 'group', 'aria-label': label }, ...buttons);
}

function statusSelect() {
  const select = el('select', { class: 'field', 'aria-label': 'Filtrar por abandono' },
    ...STATUSES.map(([value, text]) => el('option', { value, selected: value === filters.status || null }, text)));
  select.addEventListener('change', () => { filters.status = select.value; load(); });
  return select;
}

function neverToggle() {
  const box = el('input', { type: 'checkbox', checked: filters.never === '1' || null });
  box.addEventListener('change', () => { filters.never = box.checked ? '1' : ''; load(); });
  return el('label', { class: 'check', title: 'Sin conexión conseguida y sin haber oído la voz' }, box, 'Nunca lo probó');
}

function table(headers, rows, emptyText) {
  if (!rows.length) return el('div', { class: 'empty', text: emptyText });
  return el('div', { class: 'table-wrap' }, el('table', {},
    el('thead', {}, el('tr', {}, ...headers.map(([text, cls]) => el('th', { class: cls, text })))),
    el('tbody', {}, ...rows)));
}

const card = (title, sub, body) => el('div', { class: 'card' },
  el('h3', { class: 'section-title', text: title }),
  el('div', { class: 'kpi-sub', style: 'margin:0 0 var(--s-3)', text: sub }),
  body);

// Barra + numero: el dato se lee sin depender del color ni de la longitud.
const bar = (value, total) => el('div', { class: 'meter' },
  el('div', { class: 'meter-track', 'aria-hidden': 'true' },
    el('span', { style: `transform:scaleX(${total ? value / total : 0})` })),
  el('b', { text: `${num(value)} · ${percent(value, total)} %` }));

function funnelCard(data) {
  const rows = data.funnel.map((step) => el('tr', {},
    el('td', { class: 'nowrap', text: step.label }),
    el('td', { class: 'meter-cell' }, bar(step.installs, data.total)),
    el('td', { class: 'right nowrap dim', text: duration(step.median_ms) })));
  return card('Embudo', 'Cuántos llegan a cada paso y el tiempo mediano desde la primera apertura.',
    table([['Paso'], ['Instalaciones'], ['Tiempo', 'right']], rows, 'Sin datos'));
}

function lastStepsCard(data) {
  const lost = data.total - data.came_back;
  const rows = data.last_steps.map((step) => el('tr', {},
    el('td', { text: step.screen || '—' }),
    el('td', { text: prettyEvent(step.event) || '—', title: step.event }),
    el('td', { class: 'meter-cell' }, bar(step.installs, lost))));
  return card('Dónde se quedaron', 'Última pantalla y último evento de quienes no han vuelto otro día.',
    table([['Pantalla'], ['Último evento'], ['Instalaciones']], rows, 'Sin datos'));
}

function failuresCard(data) {
  const rows = data.failures.map((f) => el('tr', {},
    el('td', { text: f.name === 'tts.failed' ? 'Voz' : 'Conexión' }),
    el('td', { text: f.platform || '—' }),
    el('td', { text: f.reason || 'unknown' }),
    el('td', { text: f.app_version ? `v${f.app_version}` : '—' }),
    el('td', { class: 'right', text: num(f.installs) }),
    el('td', { class: 'right', text: num(f.times) })));
  return card('Fallos de conexión y voz', 'No incluye a quienes volvieron: su detalle ya se borró.',
    table([['Tipo'], ['Plataforma'], ['Motivo'], ['Versión'], ['Instalaciones', 'right'], ['Veces', 'right']],
      rows, 'Sin fallos registrados'));
}

function statusBadge(row) {
  if (row.returned_at) return el('span', { class: 'badge badge-new', text: 'Volvió' });
  if (row.idle_days < 15) return el('span', { class: 'badge badge-mut', text: 'En observación' });
  return el('span', { class: 'badge badge-warn', text: `${row.idle_days} días sin volver` });
}

function installsCard(data) {
  const rows = data.installs.map((row) => {
    const id = `${row.machine_id.slice(0, 10)}…`;
    return el('tr', { class: 'clickable', onclick: () => showTimeline(row) },
      el('td', {}, el('button', { type: 'button', class: 'link mono', 'aria-label': `Ver línea de tiempo de ${id}`, text: id })),
      el('td', { class: 'nowrap dim', text: date(row.created_at) }),
      el('td', { text: row.country || '—' }),
      el('td', { text: row.first_installed_version ? `v${row.first_installed_version}` : '—' }),
      el('td', { text: prettyEvent(row.last_event) || '—', title: row.last_event }),
      el('td', { text: row.last_error ? `${row.last_error.name} ${row.last_error.reason || ''}` : '—' }),
      el('td', {}, statusBadge(row)));
  });
  const shown = data.total > data.installs.length ? `Las ${data.installs.length} más recientes de ${num(data.total)}; la descarga las trae todas.` : 'Clic para ver la línea de tiempo.';
  return card('Instalaciones', shown,
    table([['Instalación'], ['Primera apertura'], ['País'], ['Versión'], ['Último evento'], ['Último error'], ['Estado']],
      rows, 'Sin instalaciones con estos filtros'));
}

async function showTimeline(row) {
  openDrawer(skeleton(6));
  const events = await api.get(`/api/dashboard/nuevos/${encodeURIComponent(row.machine_id)}/events`);
  const rows = events.map((e) => el('tr', {},
    el('td', { class: 'nowrap dim mono', text: `+${duration(Number(e.ms_since_install))}` }),
    el('td', { class: 'nowrap', text: prettyEvent(e.name), title: e.name }),
    el('td', { class: 'mono', text: Object.entries(e.props).map(([k, v]) => `${k}=${v}`).join(' ') })));

  openDrawer(
    el('div', { class: 'drawer-head' },
      el('div', {}, el('h3', { text: 'Línea de tiempo' }), el('div', { class: 'mono', text: row.machine_id })),
      el('button', { type: 'button', class: 'btn btn-sm', style: 'margin-left:auto', 'aria-label': 'Cerrar', onclick: closeDrawer }, '✕')),
    table([['Momento'], ['Evento'], ['Detalle']], rows,
      row.returned_at ? 'Volvió: su detalle se borró' : 'Sin eventos'));
}

function render(data) {
  if (!data.total && filters.status === 'all' && !filters.never) {
    content.replaceChildren(el('div', { class: 'card empty', text: 'Todavía no llega ningún dato. Aparecerán las instalaciones nuevas desde la versión de la app que los envíe.' }));
    return;
  }
  content.replaceChildren(
    el('div', { class: 'kpis' },
      kpi('Instalaciones nuevas', num(data.total), 'Con los filtros actuales'),
      kpi('Nunca lo probaron', num(data.never_tried), `${percent(data.never_tried, data.total)} % sin conectar ni oír la voz`, 'yellow'),
      kpi('Volvieron otro día', num(data.came_back), `${percent(data.came_back, data.total)} %`, 'green')),
    el('div', { class: 'stack' }, funnelCard(data), lastStepsCard(data), failuresCard(data), installsCard(data)));
}

async function load() {
  const id = ++requestId;
  downloads.forEach((link) => { link.href = `/api/export/nuevos.${link.dataset.format}${query()}`; });
  const data = await api.get(`/api/dashboard/nuevos${query()}`);
  // Si mientras tanto se cambio un filtro, esta respuesta ya no vale.
  if (id === requestId) render(data);
}

export async function newUsersPage(view) {
  content = el('div', {}, skeleton(4));
  downloads = ['csv', 'json'].map((format) => el('a', {
    class: 'btn btn-sm', dataset: { format }, title: format === 'csv' ? 'Resumen por instalación' : 'Resumen y todos los eventos',
  }, `⬇ ${format.toUpperCase()}`));

  view.append(
    el('div', { class: 'page-head' },
      el('div', {}, el('h2', { text: 'Nuevos' }),
        el('div', { class: 'sub', text: 'Primeras 24 horas de cada instalación nueva. Todo se borra a los 90 días.' })),
      el('div', { class: 'filters', style: 'margin:0' },
        segmented('Periodo de instalación', PERIODS, 'days'), statusSelect(), neverToggle(), ...downloads)),
    content);
  await load();
}

export async function newUsersRefresh() {
  await load();
}
