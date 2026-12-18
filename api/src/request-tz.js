'use strict';

// Zona horaria de la peticion en curso (?tz=). Sin ella, la del servidor.
// Los agregados diarios ya guardados siguen cortados en la zona del servidor.

const { AsyncLocalStorage } = require('node:async_hooks');
const config = require('./config');

const store = new AsyncLocalStorage();
const VALID = new Set([...Intl.supportedValuesOf('timeZone'), 'UTC']);

const currentTz = () => store.getStore() || config.tzDisplay;

function tzMiddleware(req, res, next) {
  const { tz } = req.query;
  if (typeof tz === 'string' && VALID.has(tz)) return store.run(tz, next);
  next();
}

module.exports = { currentTz, tzMiddleware };
