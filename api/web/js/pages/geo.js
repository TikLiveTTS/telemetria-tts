import { api } from '../api.js';
import { el, num, compact, minutes, date, relative, skeleton, countryName, avatar, creatorPhoto, platformPill, prettyEvent, CONNECTOR_LABELS } from '../format.js';
import { barChart, updateChart } from '../charts.js';
import { openDrawer, closeDrawer } from '../drawer.js';
import { openModal, closeModal } from '../modal.js';
import { flatMap, hasWebGL } from '../flatmap.js';

// Mapa real con MapLibre GL, sin API key: estilo vectorial gratis de CARTO
// (Positron) con sus propios tiles/sprite/glyphs, nitido a cualquier zoom.
const BASEMAP_STYLE = 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json';

let map = null;
let mapReady = false;
let pendingPoints = null; // llegados antes de que el mapa cargara
const shown = new Set(['live']); // estados visibles; por defecto solo en live
const allPoints = (live) => [...live.points.map((p) => ({ ...p, st: 'live' })), ...(live.other_points || [])];
const STATE_COLORS = { live: '#F0213A', idle: '#f59e0b', open: '#9ca3af' };
let flat = null; // mapa SVG cuando no hay WebGL
let flatPoints = [];

function paintFlat() {
  flat.setPoints(flatPoints
    .filter((p) => p.lat != null && p.lon != null && visible.has(p.st || 'live'))
    .map((p) => ({
      lat: p.lat, lon: p.lon, color: STATE_COLORS[p.st || 'live'],
      title: [p.city, countryName(p.country_code, p.country)].filter(Boolean).join(', '),
      onSelect: () => showInstall(p.machine_id),
    })));
}

export function applyFilter() {
  if (flat) return paintFlat();
  if (mapReady && map.getLayer('point')) map.setFilter('point', ['in', ['get', 'st'], ['literal', [...visible]]]);
}

export function destroyMap() {
  if (map) { map.remove(); map = null; }
  flat = null;
  mapReady = false;
}

function pointsToGeoJson(points) {
  return {
    type: 'FeatureCollection',
    features: points
      .filter((p) => p.lat != null && p.lon != null)
      .map((p) => ({
        type: 'Feature',
        properties: { st: p.st || 'live', machine_id: p.machine_id, city: p.city || '', country: countryName(p.country_code, p.country) },
        geometry: { type: 'Point', coordinates: [Number(p.lon), Number(p.lat)] },
      })),
  };
}

// Actualiza los puntos de un mapa YA cargado, sin recrearlo (usado por el
// refresco periodico: recrear el mapa cada 60s reiniciaria zoom/posicion).
export function updateMapPoints(points) {
  if (flat) { flatPoints = points; paintFlat(); return; }
  if (!mapReady) { pendingPoints = points; return; }
  const source = map.getSource('points');
  if (source) source.setData(pointsToGeoJson(points));
}

// `visible`: estados que se pintan; el Historial pasa los suyos.
let visible = shown;
export function renderMap(container, points, states = shown) {
  visible = states;
  destroyMap();
  pendingPoints = null;
  if (!hasWebGL()) {
    flat = flatMap(container);
    updateMapPoints(points);
    return;
  }

  map = new maplibregl.Map({
    container,
    style: BASEMAP_STYLE,
    center: [10, 20],
    zoom: 1.1,
    attributionControl: { compact: true },
  });

  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-left');
  map.addControl(new maplibregl.FullscreenControl(), 'top-left');

  map.on('load', () => {
    map.addSource('points', {
      type: 'geojson',
      data: pointsToGeoJson(pendingPoints || points),
    });

    map.addLayer({
      id: 'point',
      type: 'circle',
      source: 'points',
      paint: {
        'circle-color': ['match', ['get', 'st'], 'live', STATE_COLORS.live, 'idle', STATE_COLORS.idle, STATE_COLORS.open],
        'circle-radius': 6,
        'circle-stroke-width': 2,
        'circle-stroke-color': '#fff',
      },
    });

    const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false });
    const showPopup = (lngLat, html) => {
      popup.setLngLat(lngLat).setHTML(`<div style="font-size:12px;color:#111;line-height:1.4">${html}</div>`).addTo(map);
    };

    map.on('mouseenter', 'point', (e) => {
      map.getCanvas().style.cursor = 'pointer';
      const p = e.features[0].properties;
      const label = [p.city, p.country].filter(Boolean).join(', ') || 'Ubicacion desconocida';
      showPopup(e.features[0].geometry.coordinates, `<b>${label}</b><br>1 usuario`);
    });
    map.on('mouseleave', 'point', () => { map.getCanvas().style.cursor = ''; popup.remove(); });
    // ponytail: si varios usuarios comparten coordenadas exactas, el clic abre solo el de arriba.
    map.on('click', 'point', (e) => {
      popup.remove();
      showInstall(e.features[0].properties.machine_id);
    });

    mapReady = true;
    applyFilter();
  });
}

// Codigo de un solo uso para una app cuya credencial quedo desincronizada.
function recoverySection(machineId) {
  const url = `/api/dashboard/installs/${encodeURIComponent(machineId)}/recovery-grant`;
  const out = el('div', { role: 'status', style: 'margin-top:var(--s-2)' });
  const issue = el('button', { class: 'btn btn-sm', type: 'button' }, 'Emitir código de recuperación');

  issue.addEventListener('click', async () => {
    issue.disabled = true;
    try {
      const { code, expiresAt } = await api.post(url);
      const cancel = el('button', { class: 'btn btn-sm', type: 'button' }, 'Anular');
      cancel.addEventListener('click', async () => {
        await api.del(url);
        out.replaceChildren(el('span', { class: 'dim', text: 'Código anulado.' }));
      });
      out.replaceChildren(
        el('code', { class: 'snippet', text: code }),
        el('div', { class: 'dim', style: 'font-size:var(--fs-xs);margin-bottom:var(--s-2)',
          text: `Dáselo al usuario. Sirve una vez y caduca: ${date(expiresAt)}. No se vuelve a mostrar.` }),
        cancel);
    } catch (err) {
      out.replaceChildren(el('span', { class: 'dim', text: err.message }));
    } finally {
      issue.disabled = false;
    }
  });

  return el('div', { style: 'margin-bottom:var(--s-5)' },
    el('div', { class: 'section-title', text: 'Credencial de la app' }), issue, out);
}

// Ficha de la instalacion: perfil de creador, redes y su uso de la app.
export async function showInstall(machineId) {
  openDrawer(skeleton(6));
  let p;
  try {
    p = await api.get(`/api/dashboard/installs/${encodeURIComponent(machineId)}`);
  } catch (err) {
    openDrawer(el('div', { class: 'empty', text: err.message }));
    return;
  }

  const main = p.creators[0];
  const name = main ? (main.display_name || `@${main.username}`) : 'Usuario sin canal vinculado';
  const location = [p.city, countryName(p.country_code, p.country)].filter((x) => x && x !== '—').join(', ');

  const list = (title, items, render) => items.length
    ? [el('div', { class: 'section-title', text: title }), el('div', { style: 'margin-bottom:var(--s-5)' }, ...items.map(render))]
    : [];
  const line = (...children) => el('div', { style: 'display:flex;gap:8px;align-items:center;margin-bottom:4px;font-size:var(--fs-sm)' }, ...children);

  openDrawer(
    el('div', { class: 'drawer-head' },
      avatar(main && creatorPhoto(main.id, main.has_avatar, main.avatar_v, main.avatar_url), name, true),
      el('div', {},
        el('h3', { text: name }),
        el('div', { class: 'dim', style: 'font-size:var(--fs-sm)', text: location || 'Ubicacion desconocida' })
      ),
      el('button', { class: 'btn btn-sm', style: 'margin-left:auto', onclick: closeDrawer }, '✕')
    ),

    ...list('Redes sociales', p.creators, (c) => line(
      platformPill(c.platform),
      el('a', { href: c.channel_url || '#', target: '_blank', rel: 'noopener noreferrer' }, `@${c.username}`),
      el('span', { class: 'dim', style: 'font-size:var(--fs-xs)', text: `${compact(c.follower_count)} seguidores` })
    )),

    el('dl', { class: 'kv', style: 'margin-bottom:var(--s-5)' },
      el('dt', { text: 'ID interno' }), el('dd', { class: 'mono', text: p.user_id || '—' }),
      el('dt', { text: 'Sesiones' }), el('dd', { text: num(p.total_sessions) }),
      el('dt', { text: 'Tiempo total' }), el('dd', { text: minutes(p.total_minutes) }),
      el('dt', { text: 'Primera vez' }), el('dd', { text: date(p.first_seen_at) }),
      el('dt', { text: 'Ultima vez' }), el('dd', { text: relative(p.last_seen_at) }),
      el('dt', { text: 'Version app' }), el('dd', { text: p.app_version ? `v${p.app_version}` : '—' }),
      el('dt', { text: 'Sistema' }), el('dd', { text: [p.os_platform, p.os_release].filter(Boolean).join(' ') || '—' }),
      el('dt', { text: 'Idioma' }), el('dd', { text: p.locale || '—' })
    ),

    recoverySection(machineId),

    // La etiqueta enlaza al canal registrado en esa plataforma, si lo hay.
    ...list('Plataformas usadas', p.platforms, (x) => {
      const channel = p.creators.find((c) => c.platform === x.platform && c.channel_url);
      return line(
        channel
          ? el('a', { href: channel.channel_url, target: '_blank', rel: 'noopener noreferrer', title: `Abrir @${channel.username}` }, platformPill(x.platform))
          : el('span', { title: 'Sin canal registrado en esta plataforma' }, platformPill(x.platform)),
        el('span', { class: 'dim', text: `${num(x.sessions)} sesiones` })
      );
    }),

    ...list('Funciones mas usadas', p.features, (f) => line(
      el('span', { title: `${f.connector}.${f.name}`, text: `${CONNECTOR_LABELS[f.connector] || f.connector} · ${prettyEvent(f.name)}` }),
      el('span', { class: 'dim', style: 'margin-left:auto', text: num(f.uses) })
    )),

    ...list('Ultimas sesiones', p.recent_sessions, (s) => line(
      el('span', { text: date(s.started_at) }),
      el('span', { class: 'dim', text: s.ended_at ? minutes(s.session_duration_minutes) : 'abierta' }),
      el('span', { class: 'dim', style: 'margin-left:auto', text: s.app_version ? `v${s.app_version}` : '' })
    ))
  );
}

let statValueEl = null;
let statWithoutGeoEl = null;
let statOtherEl = null;

function statCard(live) {
  statValueEl = el('div', { class: 'map-stat-value' });
  statWithoutGeoEl = el('div', { class: 'map-stat-label' });
  statOtherEl = el('div', { class: 'map-stat-label', title: 'Marca para verlas tambien en el mapa' });
  updateStatCard(live);

  return el('div', { class: 'map-stat-card' },
    el('div', { class: 'map-stat-label', text: 'En live' }),
    statValueEl,
    statWithoutGeoEl,
    statOtherEl
  );
}

function updateStatCard(live) {
  if (!statValueEl) return;
  statValueEl.textContent = num(live.count);
  statWithoutGeoEl.textContent = `+${num(live.without_geo)} sin ubicacion`;
  statWithoutGeoEl.hidden = !live.without_geo;
  // Fuera del mapa: conectadas sin actividad y apps abiertas sin directo.
  statOtherEl.replaceChildren(
    ...[['idle', live.idle, 'conectadas sin actividad'], ['open', live.open, 'apps abiertas']]
      .filter(([, n]) => n)
      .map(([st, n, txt]) => el('label', { style: 'display:block;cursor:pointer' },
        el('input', { type: 'checkbox', checked: shown.has(st), onchange: (e) => { e.target.checked ? shown.add(st) : shown.delete(st); applyFilter(); } }),
        ` ${num(n)} ${txt}`)));
  statOtherEl.hidden = !statOtherEl.children.length;
}

let countriesChart = null;
let countriesTbody = null;
let renderId = 0;

function countryRow(c) {
  return el('tr', {},
    el('td', { text: countryName(c.country_code, c.country) }),
    el('td', { class: 'right', text: num(c.installs) }),
    el('td', { class: 'right', text: num(c.sessions) }),
    el('td', { class: 'right nowrap', title: 'Tiempo total acumulado (formato h m)', text: minutes(c.minutes) })
  );
}

const countriesTable = (tbody) => el('table', {},
  el('thead', {}, el('tr', {},
    el('th', { text: 'Pais' }),
    el('th', { class: 'right', text: 'Instalaciones' }),
    el('th', { class: 'right', text: 'Sesiones historicas' }),
    el('th', { class: 'right', text: 'Tiempo historico' })
  )),
  tbody
);

// Lista completa en un modal: la tarjeta solo trae los 20 primeros.
async function openAllCountries() {
  openModal(el('div', { class: 'section-title', text: 'Detalle historico por pais' }), skeleton(3));
  let rows;
  try {
    rows = await api.get('/api/dashboard/geo/countries?limit=250');
  } catch (err) {
    openModal(el('div', { class: 'empty', text: err.message }));
    return;
  }
  openModal(
    el('div', { class: 'section-title', style: 'display:flex;align-items:center' },
      `Detalle historico por pais (${rows.length})`,
      el('button', { class: 'btn btn-sm', style: 'margin-left:auto', onclick: closeModal }, 'Cerrar')),
    el('div', { class: 'table-wrap', style: 'max-height:70vh;overflow-y:auto' },
      countriesTable(el('tbody', {}, rows.map(countryRow))))
  );
}

export async function geoPage(view) {
  const myId = ++renderId;
  view.append(skeleton(3));

  const [live, countries] = await Promise.all([
    api.get('/api/dashboard/geo/live'),
    api.get('/api/dashboard/geo/countries?limit=20'),
  ]);

  if (myId !== renderId || !view.isConnected) return; // se navego a otra pagina mientras esperaba

  const mapDiv = el('div', { id: 'map-canvas' });
  countriesTbody = el('tbody', {}, countries.length
    ? countries.map(countryRow)
    : el('tr', {}, el('td', { colspan: 4 }, el('div', { class: 'empty', text: 'Sin datos' })))
  );

  view.replaceChildren(
    el('div', { class: 'page-head' },
      el('div', {}, el('h2', { text: 'Geografia' }),
        el('div', { class: 'sub', text: 'Puntos: usuarios en live (conectados a su plataforma y con actividad en los ultimos 30 min). Quien solo tiene la app abierta o se olvido de desconectar se ve en Sesiones' }))
    ),

    el('div', { class: 'card', style: 'margin-bottom:var(--s-5)' },
      el('div', { class: 'section-title', text: 'En live ahora' }),
      el('div', { id: 'map-wrap' },
        mapDiv,
        statCard(live)
      )
    ),

    el('div', { class: 'grid-2' },
      el('div', { class: 'card' },
        el('div', { class: 'section-title', text: 'Instalaciones historicas por pais' }),
        el('div', { class: 'sub', text: 'Acumuladas desde el inicio' }),
        el('div', { class: 'chart-box' }, el('canvas', { id: 'c-countries' }))
      ),
      el('div', { class: 'card' },
        el('div', { class: 'section-title', style: 'display:flex;align-items:center' },
          'Detalle historico por pais',
          el('button', { class: 'btn btn-sm', style: 'margin-left:auto', onclick: openAllCountries }, 'Ver lista completa')),
        el('div', { class: 'table-wrap', style: 'max-height:250px;overflow-y:auto' },
          countriesTable(countriesTbody)
        )
      )
    )
  );

  renderMap(mapDiv, allPoints(live));

  countriesChart = countries.length
    ? barChart(
        document.getElementById('c-countries'),
        countries.slice(0, 10).map((c) => countryName(c.country_code, c.country)),
        countries.slice(0, 10).map((c) => c.installs),
        { horizontal: true, label: 'Instalaciones historicas' }
      )
    : null;
}

// Refresco periodico: solo pide datos nuevos y los aplica al mapa/chart/tabla
// existentes. Nunca destruye el mapa (perderia zoom/posicion) ni el chart.
export async function geoRefresh() {
  const myId = renderId;
  const [live, countries] = await Promise.all([
    api.get('/api/dashboard/geo/live'),
    api.get('/api/dashboard/geo/countries?limit=20'),
  ]);
  if (myId !== renderId) return; // se navego a otra pagina mientras esperaba

  updateMapPoints(allPoints(live));
  updateStatCard(live);

  if (countries.length) {
    const labels = countries.slice(0, 10).map((c) => countryName(c.country_code, c.country));
    const data = countries.slice(0, 10).map((c) => c.installs);
    if (countriesChart) updateChart(countriesChart, labels, [data]);
    else countriesChart = barChart(document.getElementById('c-countries'), labels, data, { horizontal: true, label: 'Instalaciones historicas' });
  }

  if (countriesTbody) {
    countriesTbody.replaceChildren(...(countries.length
      ? countries.map(countryRow)
      : [el('tr', {}, el('td', { colspan: 4 }, el('div', { class: 'empty', text: 'Sin datos' })))]));
  }
}
