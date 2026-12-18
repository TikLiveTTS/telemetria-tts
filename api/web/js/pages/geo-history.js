import { api } from '../api.js';
import { el, num, skeleton } from '../format.js';
import { stackedBarChart } from '../charts.js';
import { downloadButtons } from '../download.js';
import { renderMap, updateMapPoints, applyFilter } from './geo.js';

// Historial geografico: apps abiertas en el tiempo, separadas por lo que
// estaban haciendo, y un cursor para ver el mapa en cualquier momento.
const H = 3600 * 1000;
const RANGES = [
  { label: '48 h', days: 2, bucketMs: H / 4 },
  { label: '7 dias', days: 7, bucketMs: H },
  { label: '30 dias', days: 30, bucketMs: 6 * H },
  { label: '90 dias', days: 90, bucketMs: 24 * H },
  { label: '365 dias', days: 365, bucketMs: 24 * H },
];
const PLAY_MS = 400; // por barra a velocidad x1
const SPEEDS = [1, 2, 4, 8];
// Igual que "app abierta" en vivo: sin latido en 5 min ya no cuenta.
const GRACE_MS = 5 * 60 * 1000;
// De mas a menos actividad: ese es tambien el orden de apilado. Mismos colores
// que los puntos del mapa.
const STATES = [
  { key: 'live', label: 'En live', color: '#F0213A' },
  { key: 'idle', label: 'Conectada sin actividad', color: '#f59e0b' },
  { key: 'open', label: 'Solo app abierta', color: '#9ca3af' },
];
const rank = (st) => STATES.findIndex((s) => s.key === st);

let range = RANGES[0];
let speed = 1;
let onKey = null;
const visible = new Set(STATES.map((s) => s.key));

// Estado de una sesion dentro del tramo [a, b): el mas activo que se solape.
function stateIn(session, a, b) {
  let best = 'open';
  for (const [from, to, st] of session.spans) {
    if (from < b && to > a && rank(st) < rank(best)) best = st;
  }
  return best;
}

export async function geoHistoryPage(view) {
  view.append(skeleton(3));
  const rows = await api.get(`/api/dashboard/geo/history?days=${range.days}`);
  if (!view.isConnected) return; // se navego a otra pagina mientras esperaba
  const sessions = rows.map((r) => ({ ...r, s: Date.parse(r.start), e: Date.parse(r.end) + GRACE_MS }));

  const { bucketMs } = range;
  const buckets = Math.ceil(range.days * 24 * H / bucketMs);
  const now = Date.now();
  const from = now - buckets * bucketMs;
  const daily = bucketMs >= 24 * H;
  const fmt = (ms) => new Date(ms).toLocaleString('es', daily
    ? { day: '2-digit', month: 'short', year: '2-digit' }
    : { weekday: 'short', day: range.days > 2 ? '2-digit' : undefined, hour: '2-digit', minute: '2-digit' });

  // Un punto por usuario y tramo, con su estado mas activo en ese tramo.
  const openIn = (i) => {
    const a = from + i * bucketMs, b = a + bucketMs;
    const byUser = new Map();
    for (const x of sessions) {
      if (x.s >= b || x.e <= a) continue;
      const st = stateIn(x, a, b);
      const prev = byUser.get(x.machine_id);
      if (!prev || rank(st) < rank(prev.st)) byUser.set(x.machine_id, { ...x, st });
    }
    return [...byUser.values()];
  };
  const last = buckets - 1;
  const points = Array.from({ length: buckets }, (_, i) => openIn(i));
  const series = STATES.map((s) => points.map((p) => p.filter((x) => x.st === s.key).length));
  const labels = points.map((_, i) => fmt(from + i * bucketMs));

  const slider = el('input', { type: 'range', min: 0, max: last, value: last, 'aria-label': 'Momento' });
  const timeLabel = el('b');
  const playBtn = el('button', { class: 'btn', title: 'Reproducir', text: '▶' });
  const countLabel = el('div', { class: 'map-stat-value' });
  const stateCounts = STATES.map(() => el('b'));
  const mapDiv = el('div', { id: 'map-canvas' });
  const canvas = el('canvas', { role: 'img', 'aria-label': 'Apps abiertas por estado a lo largo del tiempo' });
  const prevBtn = el('button', { class: 'btn', title: 'Paso atras (←)', text: '◀' });
  const nextBtn = el('button', { class: 'btn', title: 'Paso adelante (→)', text: '▶|' });
  const speedSel = el('select', { class: 'field', 'aria-label': 'Velocidad', title: 'Velocidad de reproduccion' },
    ...SPEEDS.map((v) => el('option', { value: v, selected: v === speed }, `x${v}`)));
  const sel = el('select', { class: 'field', 'aria-label': 'Rango del historial' },
    ...RANGES.map((r) => el('option', { value: r.days, selected: r === range }, r.label)));
  sel.addEventListener('change', () => {
    range = RANGES.find((r) => r.days === Number(sel.value));
    geoHistoryPage(view);
  });

  const stateToggle = (s, i) => {
    const box = el('input', { type: 'checkbox', checked: visible.has(s.key) || null });
    box.addEventListener('change', () => {
      box.checked ? visible.add(s.key) : visible.delete(s.key);
      chart.setDatasetVisibility(i, box.checked);
      chart.update('none');
      applyFilter();
    });
    return el('label', { class: 'check' }, box,
      el('span', { class: 'dot', style: `background:${s.color}`, 'aria-hidden': 'true' }), s.label, stateCounts[i]);
  };

  const exportRows = () => points.map((p, i) => ({
    desde: new Date(from + i * bucketMs).toISOString(),
    hasta: new Date(from + (i + 1) * bucketMs).toISOString(),
    apps_abiertas: p.length,
    en_live: series[0][i],
    conectadas_sin_actividad: series[1][i],
    solo_app_abierta: series[2][i],
  }));

  view.replaceChildren(
    el('div', { class: 'page-head' },
      el('div', {}, el('h2', { text: 'Historial geografico' }),
        el('div', { class: 'sub', text: `Ultimos ${range.label}. Mueve el cursor o pulsa una barra para ver ese momento. "En live" se reconstruye con las conexiones y la actividad de cada sesion` })),
      el('div', { class: 'filters', style: 'margin:0' }, sel,
        ...downloadButtons(() => `historial_${range.days}d`, exportRows))
    ),
    el('div', { class: 'card' },
      el('div', { id: 'map-wrap' }, mapDiv,
        el('div', { class: 'map-stat-card' },
          el('div', { class: 'map-stat-label', text: 'Apps abiertas' }), countLabel)),
      el('div', { class: 'filters', style: 'margin:var(--s-4) 0 0;gap:var(--s-5)' }, ...STATES.map(stateToggle)),
      el('div', { class: 'chart-box', style: 'height:180px;margin-top:var(--s-3)' }, canvas),
      el('div', { class: 'geo-time' }, prevBtn, playBtn, nextBtn, slider, speedSel, timeLabel)
    )
  );

  const chart = stackedBarChart(canvas, labels, STATES.map((s, i) => ({ label: s.label, data: series[i], color: s.color })));
  chart.options.plugins.legend = { display: false };
  STATES.forEach((s, i) => chart.setDatasetVisibility(i, visible.has(s.key)));

  const show = () => {
    const i = Number(slider.value);
    timeLabel.textContent = i === last ? 'Ahora' : fmt(from + i * bucketMs);
    countLabel.textContent = num(points[i].length);
    stateCounts.forEach((node, k) => { node.textContent = num(series[k][i]); });
    updateMapPoints(points[i]);
    // El tramo elegido a color pleno; los demas atenuados.
    chart.data.datasets.forEach((d, k) => {
      d.backgroundColor = points.map((_, j) => (j === i ? STATES[k].color : STATES[k].color + '66'));
    });
    chart.update('none');
  };

  chart.options.onClick = (_, els) => {
    if (!els.length) return;
    slider.value = els[0].index;
    show();
  };
  slider.addEventListener('input', show);

  const go = (i) => { slider.value = Math.min(last, Math.max(0, i)); show(); };
  let timer = null;
  const stop = () => { clearInterval(timer); timer = null; playBtn.textContent = '▶'; };
  const play = () => {
    clearInterval(timer);
    timer = setInterval(() => {
      // Se navego a otra pagina: el cursor ya no esta en el DOM.
      if (!slider.isConnected || Number(slider.value) >= last) return stop();
      go(Number(slider.value) + 1);
    }, PLAY_MS / speed);
  };
  const toggle = () => {
    if (timer) return stop();
    if (Number(slider.value) >= last) slider.value = 0;
    playBtn.textContent = '❚❚';
    play();
  };
  playBtn.addEventListener('click', toggle);
  prevBtn.addEventListener('click', () => { stop(); go(Number(slider.value) - 1); });
  nextBtn.addEventListener('click', () => { stop(); go(Number(slider.value) + 1); });
  speedSel.addEventListener('change', () => { speed = Number(speedSel.value); if (timer) play(); });

  // Teclado: ← → un paso, espacio reproduce. Se desengancha solo al salir de la pagina.
  if (onKey) document.removeEventListener('keydown', onKey);
  onKey = (e) => {
    if (!slider.isConnected) { document.removeEventListener('keydown', onKey); return stop(); }
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) && e.target !== slider) return;
    if (e.key === 'ArrowLeft') { stop(); go(Number(slider.value) - 1); }
    else if (e.key === 'ArrowRight') { stop(); go(Number(slider.value) + 1); }
    else if (e.key === ' ') toggle();
    else return;
    e.preventDefault();
  };
  document.addEventListener('keydown', onKey);

  renderMap(mapDiv, points[last], visible);
  show();
}
