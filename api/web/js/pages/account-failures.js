// Fallas de la app al hablar con el servicio de cuentas, por causa. Sirve para
// separar un bloqueo de red (proveedor de internet) de un problema nuestro.

import { api } from '../api.js';
import { el, num, skeleton, countryName } from '../format.js';
import { barChart, stackedBarChart, destroyCharts, COLORS } from '../charts.js';
import { downloadButtons } from '../download.js';
import { kpi } from './habits.js';

const PERIODS = [[7, '7 días'], [30, '30 días'], [90, '90 días'], [365, '1 año']];
const GROUPS = [
  { key: 'red', label: 'Probable red o proveedor de internet', color: COLORS.warn },
  { key: 'ambiguo', label: 'Sin respuesta a tiempo (ambiguo)', color: '#60a5fa' },
  { key: 'otro', label: 'Servidor, equipo del usuario u otro', color: '#9ca3af' },
];
// Mismas causas que clasifica la app (features/telemetria/connectors/auth.js).
const CAUSES = {
  dns: ['El dominio no resuelve', 'red', 'Típico de un proveedor que bloquea por DNS'],
  conexion_reiniciada: ['Conexión cortada a la mitad', 'red', 'Típico de filtrado de tráfico en la red'],
  timeout: ['Sin respuesta a tiempo', 'ambiguo', 'Puede ser la red o el servicio lento'],
  conexion_rechazada: ['Conexión rechazada', 'otro', 'Casi siempre el servidor o su firewall'],
  certificado: ['Certificado no válido', 'otro', 'Reloj o antivirus del equipo del usuario'],
  servidor_5xx: ['Error del servidor', 'otro', 'Problema nuestro'],
  desconocido: ['Sin causa clara', 'otro', 'La app no recibió detalle'],
};
const cause = (key) => CAUSES[key] || CAUSES.desconocido;
const ORIGINS = { accion: 'Al intentar algo', fondo: 'Revisión en segundo plano' };

let days = 30;

const installsOf = (rows) => new Set(rows.map((r) => r.machine_id)).size;
const eventsOf = (rows) => rows.reduce((sum, r) => sum + r.eventos, 0);

function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups].sort((a, b) => installsOf(b[1]) - installsOf(a[1]));
}

const card = (title, sub, body) => el('div', { class: 'card' },
  el('h3', { class: 'section-title', text: title }),
  el('div', { class: 'kpi-sub', style: 'margin:0 0 var(--s-3)', text: sub }),
  body);

function table(headers, rows) {
  return el('div', { class: 'table-wrap' }, el('table', {},
    el('thead', {}, el('tr', {}, ...headers.map(([text, cls]) => el('th', { class: cls, text })))),
    el('tbody', {}, ...rows)));
}

const counts = (list) => [
  el('td', { class: 'right', text: num(installsOf(list)) }),
  el('td', { class: 'right', text: num(eventsOf(list)) }),
];

function render(content, rows) {
  destroyCharts();
  if (!rows.length) {
    content.replaceChildren(el('div', { class: 'card empty', text: 'Sin fallas registradas en este periodo. Solo las envían las versiones recientes de la app.' }));
    return;
  }
  const inGroup = (key) => rows.filter((r) => cause(r.causa)[1] === key);
  const byCause = groupBy(rows, (r) => r.causa);
  const dayList = [...new Set(rows.map((r) => r.day))].sort();
  const timeline = el('canvas', { role: 'img', 'aria-label': 'Instalaciones afectadas por día y tipo de causa' });
  const causeCanvas = el('canvas', { role: 'img', 'aria-label': 'Instalaciones afectadas por causa' });

  content.replaceChildren(
    el('div', { class: 'kpis' },
      kpi('Instalaciones afectadas', num(installsOf(rows)), `${num(eventsOf(rows))} fallas en total`),
      kpi('Probable red o proveedor', num(installsOf(inGroup('red'))), 'DNS o conexión cortada', 'yellow'),
      kpi('Sin respuesta a tiempo', num(installsOf(inGroup('ambiguo'))), 'Red o servicio lento'),
      kpi('Otras causas', num(installsOf(inGroup('otro'))), 'Servidor, equipo u otro')),
    el('div', { class: 'stack' },
      card('Por día', 'Instalaciones afectadas cada día. Solo aparecen los días con fallas.',
        el('div', { class: 'chart-box' }, timeline)),
      card('Por causa', 'Instalaciones distintas afectadas.', el('div', {},
        el('div', { class: 'chart-box' }, causeCanvas),
        table([['Causa'], ['Qué suele significar'], ['Instalaciones', 'right'], ['Fallas', 'right']],
          byCause.map(([key, list]) => el('tr', {},
            el('td', { text: cause(key)[0] }), el('td', { class: 'dim', text: cause(key)[2] }), ...counts(list)))))),
      card('Por país y momento', 'El país es el de la sesión. No se guarda el nombre del proveedor de internet.',
        table([['País'], ['Causa principal'], ['Cuándo falló'], ['Instalaciones', 'right'], ['Fallas', 'right']],
          groupBy(rows, (r) => r.country_code || '').map(([code, list]) => el('tr', {},
            el('td', { text: countryName(code, 'Sin ubicación') }),
            el('td', { text: cause(groupBy(list, (r) => r.causa)[0][0])[0] }),
            el('td', { class: 'dim', text: [...new Set(list.map((r) => ORIGINS[r.origen] || '—'))].join(', ') }),
            ...counts(list)))))));

  stackedBarChart(timeline, dayList, GROUPS.map((g) => ({
    label: g.label,
    color: g.color,
    data: dayList.map((day) => installsOf(inGroup(g.key).filter((r) => r.day === day))),
  })));
  barChart(causeCanvas, byCause.map(([key]) => cause(key)[0]), byCause.map(([, list]) => installsOf(list)),
    { horizontal: true, label: 'Instalaciones' });
}

export async function accountFailuresPage(view) {
  const content = el('div', {}, skeleton(4));
  let rows = [];
  const load = async () => {
    rows = await api.get(`/api/dashboard/auth-failures/detail?days=${days}`);
    render(content, rows);
  };
  const select = el('select', { class: 'field', 'aria-label': 'Periodo' },
    ...PERIODS.map(([value, text]) => el('option', { value, selected: value === days || null }, text)));
  select.addEventListener('change', () => { days = Number(select.value); load(); });

  view.append(
    el('div', { class: 'page-head' },
      el('div', {}, el('h2', { text: 'Fallas de cuentas' }),
        el('div', { class: 'sub', text: 'Veces que la app no pudo hablar con el servicio de cuentas, y por qué.' })),
      el('div', { class: 'filters', style: 'margin:0' }, select,
        ...downloadButtons(() => `fallas_cuentas_${days}d`, () => rows))),
    content);
  await load();
}
