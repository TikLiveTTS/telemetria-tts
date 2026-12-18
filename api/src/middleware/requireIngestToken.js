'use strict';

const crypto = require('crypto');
const config = require('../config');

function timingSafeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function hasValidIngestToken(req) {
  const token = req.get('X-Ingest-Token');
  return Boolean(token) && timingSafeEqual(token, config.ingestToken);
}

function requireIngestToken(req, res, next) {
  if (!hasValidIngestToken(req)) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

module.exports = { requireIngestToken, hasValidIngestToken };
