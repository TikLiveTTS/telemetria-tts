'use strict';

// IP -> pais, ciudad y coordenadas aproximadas. La IP completa no sale de este
// proceso ni se guarda: al proveedor solo se le envia la red (/24 en IPv4, /48
// en IPv6) y siempre por HTTPS.
// ponytail: ipwho.is gratuito admite 1000 consultas al dia; una base local
// (DB-IP Lite) quitaria el limite y el envio a terceros.

const net = require('node:net');
const config = require('./config');

const CACHE_MAX = 50000;
const PAUSE_AFTER_LIMIT_MS = 60 * 60 * 1000;
const cache = new Map();
let pausedUntil = 0;

const PRIVATE_RE = /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|::1$|fe80:|fc00:|fd)/i;

function nullGeo() {
  return { country: null, country_code: null, city: null, lat: null, lon: null };
}

const cleanIp = (raw) => String(raw || '').replace(/^::ffff:/i, '').trim();

// Los tres primeros grupos de una IPv6, expandiendo el "::".
function ipv6Prefix(ip) {
  const [head, tail] = ip.split('::').map((part) => (part ? part.split(':') : []));
  const groups = tail === undefined ? head : [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
  return `${groups.slice(0, 3).join(':')}::`;
}

// Red de la que viene la IP, sin identificar al equipo. null si no es una IP.
function truncateIp(raw) {
  const ip = cleanIp(raw).split('%')[0];
  if (net.isIPv4(ip)) return ip.replace(/\.\d+$/, '.0');
  if (net.isIPv6(ip)) return ipv6Prefix(ip);
  return null;
}

// Unos 11 km: suficiente para el mapa y las estadisticas.
const coarse = (value) => (typeof value === 'number' ? Math.round(value * 10) / 10 : null);

// Extrae la IP del cliente. Solo confia en X-Forwarded-For si TRUST_PROXY
// esta activo: con el puerto expuesto directo, cualquiera podria falsearla.
function clientIp(req) {
  if (config.trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    if (fwd) {
      const first = String(fwd).split(',')[0].trim();
      if (first) return cleanIp(first);
    }
  }
  return cleanIp(req.socket.remoteAddress);
}

async function geoFromIp(ip) {
  const clean = cleanIp(ip);
  const network = PRIVATE_RE.test(clean) ? null : truncateIp(clean);
  if (!network) return nullGeo();
  if (cache.has(network)) return cache.get(network);
  if (Date.now() < pausedUntil) return nullGeo();

  try {
    const res = await fetch(
      `https://ipwho.is/${encodeURIComponent(network)}?fields=success,country,country_code,city,latitude,longitude`,
      { signal: AbortSignal.timeout(4000) }
    );
    if (res.status === 429) {
      pausedUntil = Date.now() + PAUSE_AFTER_LIMIT_MS;
      console.warn('[geo] limite del proveedor alcanzado; sin geolocalizacion durante 1 h');
      return nullGeo();
    }
    const data = await res.json();
    const geo = data && data.success
      ? {
          country: data.country || null,
          country_code: data.country_code || null,
          city: data.city || null,
          lat: coarse(data.latitude),
          lon: coarse(data.longitude),
        }
      : nullGeo();

    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(network, geo);
    return geo;
  } catch (_) {
    // Fallo de red: no cachear, se reintenta la proxima vez.
    return nullGeo();
  }
}

module.exports = { geoFromIp, nullGeo, clientIp, truncateIp };
