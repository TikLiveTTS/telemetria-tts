'use strict';

// Defensa en profundidad para acciones destructivas del panel (ademas de la
// cookie sameSite=lax): si el navegador declara que la peticion no viene de este
// mismo origen, se rechaza. Sin esas cabeceras (curl, scripts) pasa; sigue
// haciendo falta la sesion.
function requireSameOrigin(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD') return next();

  const site = req.get('Sec-Fetch-Site');
  if (site && site !== 'same-origin' && site !== 'none') return res.status(403).json({ error: 'Forbidden' });

  const origin = req.get('Origin');
  if (origin) {
    let host = null;
    try { host = new URL(origin).host; } catch (_) { /* origen malformado */ }
    if (!host || host !== req.get('Host')) return res.status(403).json({ error: 'Forbidden' });
  }
  next();
}

module.exports = { requireSameOrigin };
