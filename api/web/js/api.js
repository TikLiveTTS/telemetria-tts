// Wrapper de fetch. Un 401 en cualquier punto devuelve al login.

let onUnauthorized = () => {};

export function setUnauthorizedHandler(fn) {
  onUnauthorized = fn;
}

// Zona horaria elegida ('' = la del servidor) anadida a consultas y descargas.
export function withTz(url) {
  if (!state.tz || !/^\/api\/(dashboard|export)\//.test(url)) return url;
  const next = new URL(url, location.origin);
  next.searchParams.set('tz', state.tz);
  return next.pathname + next.search;
}

async function request(url, options = {}) {
  const res = await fetch(withTz(url), {
    credentials: 'same-origin',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    ...options,
  });

  if (res.status === 401) {
    onUnauthorized();
    throw new Error('unauthorized');
  }

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (_) {
    // El proxy (Caddy/Traefik) responde texto o HTML si la API esta reiniciando
    // o tarda demasiado: no es JSON, pero tampoco un fallo del panel.
    throw new Error(res.ok
      ? 'Respuesta inesperada del servidor, reintenta en unos segundos'
      : `El servidor no esta disponible (HTTP ${res.status}), reintenta en unos segundos`);
  }

  if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data;
}

export const api = {
  get: (url) => request(url),
  del: (url) => request(url, { method: 'DELETE' }),
  post: (url, body) => request(url, { method: 'POST', body: body ? JSON.stringify(body) : undefined }),
  patch: (url, body) => request(url, { method: 'PATCH', body: JSON.stringify(body) }),
};

// Estado compartido: el periodo elegido en la cabecera.
export const state = {
  days: 30,
  tz: '',
};

export function qs(params) {
  const clean = Object.entries(params).filter(([, v]) => v !== null && v !== undefined && v !== '');
  return clean.length ? '?' + new URLSearchParams(clean).toString() : '';
}
