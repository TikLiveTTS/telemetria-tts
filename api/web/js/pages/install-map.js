import { api } from '../api.js';
import { stackedBarChart, COLORS } from '../charts.js';
import { downloadButtons } from '../download.js';
import { el, num, skeleton, countryName, toast } from '../format.js';
import { showInstall } from './geo.js';
import { flatMap, hasWebGL } from '../flatmap.js';

// Mapa coroplético: cada pais se colorea segun cuantas instalaciones ha
// tenido en toda la historia. Poligonos de Natural Earth 1:110m (v5.1.2)
// servidos desde el propio panel, en web/data/.
const BASEMAP_STYLE = 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json';
// MapLibre exige URL absoluta para los datos de una fuente geojson.
const COUNTRIES_URL = new URL('/data/countries-110m.geojson', location.origin).href;

// ISO_A2 vale "-99" en Francia y Noruega; ISO_A2_EH trae el codigo correcto.
const ISO = ['coalesce', ['get', 'ISO_A2_EH'], ['get', 'ISO_A2']];

// Tramos fijos: el mismo color significa lo mismo hoy y con 10x usuarios.
const BREAKS = [1, 5, 10, 25, 50, 75, 100, 250, 500, 1000];
// Degradado entre dos colores, interpolado en RGB.
const PALETTES = {
  'Amarillo a rojo': ['#fde047', '#b91c1c'],
  'Azul a morado': ['#7dd3fc', '#6b21a8'],
};

function gradient([from, to], n) {
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [a, b] = [rgb(from), rgb(to)];
  return Array.from({ length: n }, (_, i) =>
    `rgb(${a.map((v, k) => Math.round(v + ((b[k] - v) * i) / (n - 1))).join(',')})`);
}

// Expresion de color para MapLibre: transparente sin instalaciones, y un
// color por tramo a partir de 1.
function fillColor(installs, colors) {
  return ['case', ['==', installs, 0], 'rgba(0,0,0,0)',
    ['step', installs, colors[0], ...BREAKS.slice(1).flatMap((n, i) => [n, colors[i + 1]])]];
}

const rangeLabel = (i) => (i === BREAKS.length - 1
  ? `${num(BREAKS[i])}+`
  : BREAKS[i + 1] - 1 === BREAKS[i] ? num(BREAKS[i]) : `${num(BREAKS[i])}-${num(BREAKS[i + 1] - 1)}`);

let map = null;
let renderId = 0;
// Corte elegido: se conserva al volver a la pagina.
const MODES = [['until', 'Total hasta el día'], ['day', 'Solo ese día'], ['range', 'Rango']];
const cut = { mode: 'until', from: '', to: '' };

// Todos los dias entre dos fechas 'AAAA-MM-DD', incluidos los que no tuvieron altas.
function daysBetween(first, last) {
  const days = [];
  for (let t = Date.parse(first); t <= Date.parse(last); t += 86400000) days.push(new Date(t).toISOString().slice(0, 10));
  return days;
}

const inCut = (day) => {
  if (cut.mode === 'day') return day === cut.to;
  if (cut.mode === 'range') return day >= cut.from && day <= cut.to;
  return day <= cut.to;
};

// Conteo por pais a partir de las instalaciones del corte.
function countByCountry(rows) {
  const counts = new Map();
  for (const r of rows) {
    if (!r.country_code) continue;
    const prev = counts.get(r.country_code) || { country_code: r.country_code, country: r.country, installs: 0 };
    prev.installs += 1;
    counts.set(r.country_code, prev);
  }
  return [...counts.values()];
}

export function destroyInstallMap() {
  if (map) { map.remove(); map = null; }
}

// 'match' de MapLibre exige al menos una etiqueta: sin datos se devuelve 0.
const matchBy = (input, pairs) => (pairs.length ? ['match', input, ...pairs.flat(), 0] : 0);

// Datos del mapa listos para pintar. Un codigo por pais: MapLibre rechaza
// etiquetas repetidas en un 'match'.
function build(rows, installPoints) {
  const merged = new Map();
  for (const r of rows) {
    if (!r.country_code) continue;
    const code = r.country_code.toUpperCase();
    const prev = merged.get(code);
    merged.set(code, prev ? { ...prev, installs: prev.installs + r.installs } : { ...r, country_code: code });
  }
  const counts = [...merged.values()];
  const pairs = counts.map((r) => [r.country_code, r.installs]);
  return {
    counts,
    total: counts.reduce((acc, r) => acc + r.installs, 0),
    byCode: new Map(counts.map((r) => [r.country_code, r])),
    installs: matchBy(ISO, pairs),
    // Cada punto toma el color de su pais, con la misma escala que el relleno.
    pointInstalls: matchBy(['upcase', ['get', 'country_code']], pairs),
    pointsGeoJson: {
      type: 'FeatureCollection',
      features: installPoints.map((p) => ({
        type: 'Feature',
        properties: { machine_id: p.machine_id, country_code: p.country_code || '', city: p.city || '', country: countryName(p.country_code, p.country) },
        geometry: { type: 'Point', coordinates: [Number(p.lon), Number(p.lat)] },
      })),
    },
  };
}

function subtitle(selected, d) {
  const when = cut.mode === 'day' ? `nuevas el ${cut.to}`
    : cut.mode === 'range' ? `nuevas del ${cut.from} al ${cut.to}`
      : `acumuladas hasta el ${cut.to}`;
  const noGeo = selected.length - d.pointsGeoJson.features.length;
  return `${num(selected.length)} instalaciones ${when}, en ${num(d.counts.length)} países${noGeo ? ` (${num(noGeo)} sin punto en el mapa)` : ''}.`;
}

export async function installMapPage(view) {
  const myId = ++renderId;
  view.append(skeleton(3));

  const installs = await api.get('/api/dashboard/geo/installs');
  if (myId !== renderId || !view.isConnected) return;
  if (!installs.length) return view.replaceChildren(el('div', { class: 'card empty', text: 'Todavía no hay instalaciones.' }));

  const today = new Date().toLocaleDateString('en-CA');
  const days = daysBetween(installs[0].day, today > installs[installs.length - 1].day ? today : installs[installs.length - 1].day);
  const perDay = new Map();
  for (const r of installs) perDay.set(r.day, (perDay.get(r.day) || 0) + 1);
  const counts = days.map((d) => perDay.get(d) || 0);
  let running = 0;
  const totals = counts.map((n) => (running += n));
  cut.to = days.includes(cut.to) ? cut.to : days[days.length - 1];
  cut.from = days.includes(cut.from) ? cut.from : days[Math.max(0, days.length - 30)];

  let selected = [];
  const select = () => {
    selected = installs.filter((r) => inCut(r.day));
    const points = selected.filter((r) => r.lat != null && r.lon != null);
    return build(countByCountry(selected), points);
  };
  let data = select();
  let colors = gradient(Object.values(PALETTES)[0], BREAKS.length);

  const container = el('div', { style: 'height:520px;border-radius:var(--r-2, 8px);overflow:hidden' });
  const swatches = BREAKS.map(() => el('span', { style: 'width:14px;height:14px;border-radius:3px' }));
  const paintLegend = () => swatches.forEach((sw, i) => { sw.style.background = colors[i]; });
  paintLegend();

  let flat = null; // mapa SVG cuando no hay WebGL

  // Mismos tramos y colores que el mapa normal.
  const colorFor = (n) => (n ? colors[BREAKS.filter((limit) => n >= limit).length - 1] : 'var(--surface-3)');
  const paintFlat = () => {
    flat.colorCountries((code, name) => {
      const installsHere = data.byCode.get(code)?.installs || 0;
      return { fill: colorFor(installsHere), title: `${countryName(code, name)}: ${num(installsHere)} instalaciones` };
    });
    flat.setPoints(selected.filter((r) => r.lat != null && r.lon != null).map((r) => ({
      lat: r.lat, lon: r.lon, color: colorFor(data.byCode.get((r.country_code || '').toUpperCase())?.installs),
      title: [r.city, countryName(r.country_code, r.country)].filter(Boolean).join(', '),
      onSelect: () => showInstall(r.machine_id),
    })));
  };

  // Aplica `data` y `colors` al mapa ya cargado, sin recrearlo (se conserva el zoom).
  const repaint = () => {
    if (flat) return paintFlat();
    if (!map || !map.getLayer('countries-fill')) return;
    map.setPaintProperty('countries-fill', 'fill-color', fillColor(data.installs, colors));
    map.setPaintProperty('installs-points', 'circle-color', fillColor(data.pointInstalls, colors));
  };

  const paletteSel = el('select', { class: 'field', 'aria-label': 'Colores del mapa', style: 'margin-left:auto' },
    ...Object.keys(PALETTES).map((name) => el('option', { value: name }, name)));
  paletteSel.addEventListener('change', () => {
    colors = gradient(PALETTES[paletteSel.value], BREAKS.length);
    paintLegend();
    repaint();
  });

  const subEl = el('div', { class: 'sub' });
  const canvas = el('canvas', { 'aria-label': 'Instalaciones nuevas por día', role: 'img' });
  let chart = null;

  const apply = () => {
    if (cut.mode === 'range' && cut.from > cut.to) [cut.from, cut.to] = [cut.to, cut.from];
    data = select();
    subEl.textContent = subtitle(selected, data);
    fromInput.value = cut.from;
    toInput.value = cut.to;
    fromWrap.hidden = cut.mode !== 'range';
    slider.value = days.indexOf(cut.to);
    modeButtons.forEach((b, i) => {
      const on = MODES[i][0] === cut.mode;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    if (chart) {
      chart.data.datasets[0].backgroundColor = days.map((d) => (inCut(d) ? COLORS.accent : COLORS.muted + '60'));
      chart.update('none');
    }
    if (map && map.getSource('installs')) map.getSource('installs').setData(data.pointsGeoJson);
    repaint();
  };

  const dateInput = (label, key) => {
    const input = el('input', { type: 'date', class: 'field', 'aria-label': label, min: days[0], max: days[days.length - 1] });
    input.addEventListener('change', () => { if (input.value) { cut[key] = input.value; apply(); } });
    return input;
  };
  const fromInput = dateInput('Desde', 'from');
  const toInput = dateInput('Fecha', 'to');
  const fromWrap = el('span', {}, fromInput);
  const modeButtons = MODES.map(([mode, text]) => el('button', { type: 'button', onclick: () => { cut.mode = mode; apply(); } }, text));
  const slider = el('input', { type: 'range', min: 0, max: days.length - 1, 'aria-label': 'Recorrer los días' });
  slider.addEventListener('input', () => { cut.to = days[Number(slider.value)]; apply(); });

  const toggle = (text, layers) => {
    const box = el('input', { type: 'checkbox', checked: true });
    box.addEventListener('change', () => layers.forEach((id) => map && map.getLayer(id) &&
      map.setLayoutProperty(id, 'visibility', box.checked ? 'visible' : 'none')));
    return el('label', { class: 'kpi-sub', style: 'margin:0;display:flex;align-items:center;gap:4px' }, box, text);
  };

  const legend = el('div', { style: 'display:flex;align-items:center;gap:10px;margin-top:var(--s-3);flex-wrap:wrap' },
    el('span', { class: 'kpi-sub', style: 'margin:0', text: 'Instalaciones:' }),
    ...BREAKS.map((_, i) => el('span', { class: 'kpi-sub', style: 'margin:0;display:flex;align-items:center;gap:4px' },
      swatches[i], rangeLabel(i))),
    toggle('Paises', ['countries-fill', 'countries-line']),
    toggle('Usuarios', ['installs-points']),
    paletteSel,
  );

  view.replaceChildren(
    el('div', { class: 'page-head' },
      el('div', {}, el('h2', { text: 'Mapa de instalaciones' }), subEl),
      el('div', { class: 'filters', style: 'margin:0' },
        el('div', { class: 'seg', role: 'group', 'aria-label': 'Qué mostrar' }, ...modeButtons),
        fromWrap, toInput,
        ...downloadButtons(() => `instalaciones_${cut.mode === 'range' ? cut.from + '_' : ''}${cut.to}_${cut.mode}`, () => selected))
    ),
    el('div', { class: 'card' }, container, legend,
      el('div', { class: 'section-title', style: 'margin-top:var(--s-5)', text: 'Instalaciones nuevas por día' }),
      el('div', { class: 'chart-box', style: 'height:160px' }, canvas),
      el('div', { class: 'geo-time' }, slider)),
  );

  chart = stackedBarChart(canvas, days, [{ label: 'Nuevas ese día', data: counts, color: COLORS.accent }]);
  chart.options.plugins.legend = { display: false };
  chart.options.plugins.tooltip = { ...chart.options.plugins.tooltip, callbacks: { footer: ([item]) => `Total hasta ese día: ${num(totals[item.dataIndex])}` } };
  chart.options.onClick = (_, els) => { if (els.length) { cut.to = days[els[0].index]; apply(); } };
  apply();

  destroyInstallMap();
  if (!hasWebGL()) {
    // Los interruptores de capas no aplican al SVG.
    legend.querySelectorAll('input[type="checkbox"]').forEach((box) => { box.closest('label').hidden = true; });
    flat = flatMap(container);
    paintFlat();
    return;
  }
  map = new maplibregl.Map({
    container, style: BASEMAP_STYLE, center: [10, 20], zoom: 1.1,
    attributionControl: { compact: true },
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-left');
  map.addControl(new maplibregl.FullscreenControl(), 'top-left');

  map.on('load', () => {
    // Debajo de las etiquetas del mapa base, para que los nombres sigan legibles.
    const firstLabel = map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
    map.addSource('countries', { type: 'geojson', data: COUNTRIES_URL });
    map.addLayer({
      id: 'countries-fill',
      type: 'fill',
      source: 'countries',
      paint: {
        'fill-color': fillColor(data.installs, colors),
        'fill-opacity': 0.85,
      },
    }, firstLabel);
    map.addLayer({
      id: 'countries-line', type: 'line', source: 'countries',
      paint: { 'line-color': '#ffffff', 'line-width': 0.5 },
    }, firstLabel);

    map.addSource('installs', { type: 'geojson', data: data.pointsGeoJson });
    map.addLayer({
      id: 'installs-points', type: 'circle', source: 'installs',
      paint: {
        'circle-color': fillColor(data.pointInstalls, colors),
        'circle-radius': 5,
        'circle-stroke-width': 1.5,
        'circle-stroke-color': '#ffffff',
      },
    });

    const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false });
    map.on('mouseenter', 'installs-points', (e) => {
      map.getCanvas().style.cursor = 'pointer';
      const p = e.features[0].properties;
      popup.setLngLat(e.features[0].geometry.coordinates)
        .setDOMContent(el('div', { style: 'color:#111;font-size:12px' },
          el('strong', { text: [p.city, p.country].filter(Boolean).join(', ') || 'Ubicacion desconocida' }),
          el('div', { text: '1 instalacion' })))
        .addTo(map);
    });
    map.on('mouseleave', 'installs-points', () => { map.getCanvas().style.cursor = ''; popup.remove(); });
    map.on('click', 'installs-points', (e) => { popup.remove(); showInstall(e.features[0].properties.machine_id); });
    map.on('mousemove', 'countries-fill', (e) => {
      if (map.queryRenderedFeatures(e.point, { layers: ['installs-points'] }).length) return;
      const p = e.features[0].properties;
      const code = p.ISO_A2_EH || p.ISO_A2;
      const r = data.byCode.get(code);
      map.getCanvas().style.cursor = 'pointer';
      popup.setLngLat(e.lngLat)
        .setDOMContent(el('div', { style: 'color:#111;font-size:12px' },
          el('strong', { text: countryName(code, p.NAME) }),
          el('div', { text: `${num(r ? r.installs : 0)} instalaciones` })))
        .addTo(map);
    });
    map.on('mouseleave', 'countries-fill', () => {
      map.getCanvas().style.cursor = '';
      popup.remove();
    });
  });
}
