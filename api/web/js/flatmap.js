// Mapa 2D en SVG para equipos sin WebGL, donde MapLibre no puede arrancar.
// Proyeccion equirectangular sobre los mismos paises que usa el mapa normal.
const NS = 'http://www.w3.org/2000/svg';
const COUNTRIES_URL = '/data/countries-110m.geojson';

export function hasWebGL() {
  const canvas = document.createElement('canvas');
  return Boolean(canvas.getContext('webgl2') || canvas.getContext('webgl'));
}

const x = (lon) => (Number(lon) + 180).toFixed(2);
const y = (lat) => (90 - Number(lat)).toFixed(2);

function svgNode(tag, attributes, title) {
  const node = document.createElementNS(NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (title) node.appendChild(document.createElementNS(NS, 'title')).textContent = title;
  return node;
}

function outline({ type, coordinates }) {
  const polygons = type === 'Polygon' ? [coordinates] : coordinates;
  return polygons.flatMap((rings) => rings.map((ring) => `M${ring.map(([lon, lat]) => `${x(lon)} ${y(lat)}`).join('L')}Z`)).join('');
}

export function flatMap(container) {
  const svg = svgNode('svg', { viewBox: '0 0 360 180', role: 'group', 'aria-label': 'Mapa del mundo' });
  svg.style.cssText = 'width:100%;height:100%;background:var(--bg)';
  const land = svg.appendChild(svgNode('g', {}));
  const dots = svg.appendChild(svgNode('g', {}));
  container.replaceChildren(svg);

  let countries = [];
  // (codigo, nombre) -> { fill, title }
  let styleOf = (code, name) => ({ fill: 'var(--surface-3)', title: name });

  const paintCountries = () => land.replaceChildren(...countries.map(({ properties, geometry }) => {
    const code = properties.ISO_A2_EH || properties.ISO_A2;
    const { fill, title } = styleOf(code, properties.NAME);
    return svgNode('path', { d: outline(geometry), fill, stroke: 'var(--border)', 'stroke-width': '0.3' }, title);
  }));

  fetch(COUNTRIES_URL)
    .then((res) => res.json())
    .then((data) => { countries = data.features; paintCountries(); })
    .catch(() => container.append('No se pudo cargar el mapa.'));

  return {
    colorCountries(next) { styleOf = next; paintCountries(); },
    // points: { lat, lon, color, title, onSelect }
    setPoints(points) {
      dots.replaceChildren(...points.map((p) => {
        const dot = svgNode('circle', {
          cx: x(p.lon), cy: y(p.lat), r: '1.4', fill: p.color, stroke: '#fff', 'stroke-width': '0.3',
          tabindex: '0', role: 'button', 'aria-label': p.title,
        }, p.title);
        dot.style.cursor = 'pointer';
        dot.addEventListener('click', p.onSelect);
        dot.addEventListener('keydown', (e) => { if (e.key === 'Enter') p.onSelect(); });
        return dot;
      }));
    },
  };
}
