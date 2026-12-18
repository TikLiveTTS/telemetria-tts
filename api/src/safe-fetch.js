'use strict';

// fetch para URLs que vienen de fuera (avatares y canales que envia la app):
// solo https y solo hacia direcciones publicas, comprobando cada redireccion.
// ponytail: se resuelve el nombre antes de pedirlo, asi que un DNS que cambie
// entre medias (rebinding) podria colarse; fijar la IP en un agente si importa.

const dns = require('node:dns/promises');
const net = require('node:net');

const MAX_REDIRECTS = 5;

const privateRanges = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
]) privateRanges.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) {
  privateRanges.addSubnet(address, prefix, 'ipv6');
}

// Las IPv4 mapeadas (::ffff:a.b.c.d) las resuelve BlockList contra las reglas IPv4.
const isPublicAddress = ({ address, family }) => !privateRanges.check(address, family === 6 ? 'ipv6' : 'ipv4');

async function assertPublicHttps(url, lookup) {
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'https:') throw new Error('solo se admite https');
  const host = hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await lookup(host, { all: true });
  if (!addresses.length || !addresses.every(isPublicAddress)) throw new Error('destino no publico');
}

async function safeFetch(url, options = {}, { lookup = dns.lookup, request = fetch } = {}) {
  let target = String(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicHttps(target, lookup);
    const res = await request(target, { ...options, redirect: 'manual' });
    const location = res.status >= 300 && res.status < 400 && res.headers.get('location');
    if (!location) return res;
    target = new URL(location, target).href;
  }
  throw new Error('demasiadas redirecciones');
}

module.exports = { safeFetch };
