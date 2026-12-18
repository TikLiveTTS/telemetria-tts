'use strict';

const express = require('express');
const q = require('../queries/dashboard');
const history = require('../queries/history');
const firstSession = require('../queries/first-session');
const config = require('../config');
const { runRollup, purgeOldEvents } = require('../jobs');
const { ingestStatus } = require('../ingest');
const ingestStats = require('../ingest-stats');
const blockedWords = require('../queries/blocked-words');
const insights = require('../queries/insights');
const product = require('../queries/product');
const { memo } = require('../memo');
const { ID_RE } = require('../middleware/validate');
const { requireSameOrigin } = require('../middleware/requireSameOrigin');
const { clientIp, normalizeIp } = require('../geo');
const { issueRecoveryGrant, listRecoveryGrants, cancelRecoveryGrant } = require('../ingest-credential');

const router = express.Router();
// Ninguna escritura del panel se acepta desde otro origen (SameSite=Lax no cubre subdominios).
router.use(requireSameOrigin);

// `days` viene del selector de periodo de la cabecera. Se acota para que
// nadie pueda pedir una ventana absurda y tumbar la DB.
function periodDays(req, def = 30) {
  const n = parseInt(req.query.days, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(3650, Math.max(1, n));
}

function blockedWordsOptions(req) {
  const k = parseInt(req.query.k, 10);
  const page = parseInt(req.query.page, 10);
  const pageSize = parseInt(req.query.pageSize, 10);
  const lang = typeof req.query.lang === 'string' ? req.query.lang.slice(0, 16) : null;
  const prefix = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 40) : null;
  return {
    days: periodDays(req),
    k: Number.isFinite(k) ? Math.min(100000, Math.max(1, k)) : config.blockedWordsK,
    page: Number.isFinite(page) ? Math.max(1, page) : 1,
    pageSize: Number.isFinite(pageSize) ? Math.min(200, Math.max(1, pageSize)) : 50,
    lang, prefix,
  };
}

// Agrupacion de la serie diaria; lista cerrada porque llega a SQL.
function dailyUnit(req) {
  return ['week', 'month'].includes(req.query.unit) ? req.query.unit : 'day';
}

function wrap(fn) {
  return async (req, res) => {
    try {
      res.json(await fn(req));
    } catch (err) {
      console.error('[dashboard]', err.message);
      res.status(500).json({ error: 'Error interno' });
    }
  };
}

router.get('/nuevos', wrap((req) => firstSession.overview(firstSession.parseFilters(req.query))));
router.get('/nuevos/:machineId/events', wrap((req) => firstSession.events([req.params.machineId])));
router.get('/summary',    wrap((req) => q.summary(periodDays(req))));
router.get('/daily',      wrap((req) => { const unit = dailyUnit(req); return memo(`daily:${unit}`, (d) => q.daily(d, unit), periodDays(req)); }));
router.get('/retention',  wrap(() => q.retention()));
router.get('/platforms',  wrap((req) => q.platformMix(periodDays(req))));
router.get('/auth-failures', wrap((req) => q.authFailures(periodDays(req))));
router.get('/versions',   wrap((req) => q.versions(periodDays(req))));
router.get('/versions/rollout', wrap((req) => memo('rollout', insights.versionRollout, periodDays(req))));
router.get('/versions/catalog', wrap(() => insights.versionCatalog()));
// Ocultar o volver a mostrar una version. Solo marca; no borra datos.
router.post('/versions/hidden', async (req, res) => {
  const { version, hidden } = req.body || {};
  if (typeof version !== 'string' || !/^[\w.+-]{1,32}$/.test(version) || typeof hidden !== 'boolean') {
    return res.status(400).json({ error: 'version u hidden invalidos' });
  }
  try {
    res.json(await insights.setVersionHidden(version, hidden));
  } catch (err) {
    console.error('[dashboard]', err.message);
    res.status(500).json({ error: 'Error interno' });
  }
});
// Cada apartado de Habitos se pide por separado: ?section=durations|hours|stickiness|churn|heatmap
router.get('/habits', (req, res) => {
  const section = String(req.query.section);
  if (!insights.HABIT_SECTIONS[section]) return res.status(400).json({ error: 'section invalida' });
  return wrap((r) => memo(`habits:${section}`, (d) => insights.habitSection(section, d), periodDays(r)))(req, res);
});
router.get('/product',    wrap((req) => memo('product', product.overview, periodDays(req))));
router.get('/activation', wrap((req) => memo('activation', insights.activation, periodDays(req))));
router.get('/features',   wrap((req) => memo('features', q.features, periodDays(req))));
router.get('/geo/installs',  wrap(() => history.installTimeline()));
router.get('/geo/countries', wrap((req) => q.countries(Math.min(250, parseInt(req.query.limit, 10) || 10))));
router.get('/geo/live',      wrap(() => q.liveMap()));
router.get('/geo/history',   wrap((req) => history.geoHistory(Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 2)))));
router.get('/auth-failures/detail', wrap((req) => history.authFailureDetail(periodDays(req))));
router.get('/blocked-words', wrap((req) => blockedWords.ranking(blockedWordsOptions(req))));
router.get('/blocked-words/summary', wrap((req) => blockedWords.summary(blockedWordsOptions(req))));

router.get('/features/:connector', wrap((req) =>
  q.featureDetail(req.params.connector, periodDays(req))
));

router.get('/sessions', wrap((req) => q.sessions({
  page: Math.max(1, parseInt(req.query.page, 10) || 1),
  pageSize: Math.min(200, Math.max(1, parseInt(req.query.pageSize, 10) || 50)),
  platform: req.query.platform || null,
  country: req.query.country || null,
  version: req.query.version || null,
  q: req.query.q || null,
  machine: req.query.machine || null,
  live: req.query.live || null,
  sort: req.query.sort || null,
  dir: req.query.dir || null,
})));

router.get('/installs/:machineId', async (req, res) => {
  try {
    const profile = await q.installProfile(req.params.machineId);
    if (!profile) return res.status(404).json({ error: 'Instalacion no encontrada' });
    res.json(profile);
  } catch (err) {
    console.error('[dashboard]', err.message);
    res.status(500).json({ error: 'Error interno' });
  }
});

// Registro de auditoria en stdout (una linea JSON). Nunca incluye el codigo.
function audit(req, event, machineId, result) {
  console.warn('[audit]', JSON.stringify({
    event,
    at: new Date().toISOString(),
    actor: req.session && req.session.u,
    ip: normalizeIp(clientIp(req)),
    machine_id: machineId,
    result,
  }));
}

// Recuperacion de una credencial desincronizada: emite o anula el codigo de un
// solo uso. Solo con sesion del panel y desde el propio panel.
function recoveryGrantRoute(event, action) {
  return async (req, res) => {
    const { machineId } = req.params;
    if (!ID_RE.test(machineId)) return res.status(400).json({ error: 'machine_id invalido' });
    try {
      const outcome = await action(machineId);
      audit(req, event, machineId, outcome ? 'ok' : 'no_encontrado');
      if (!outcome) return res.status(404).json({ error: 'no encontrado' });
      res.json(outcome === true ? { ok: true } : { ok: true, ...outcome });
    } catch (err) {
      console.error('[dashboard]', err.message);
      res.status(500).json({ error: 'Error interno' });
    }
  };
}

router.get('/recovery-grants', wrap(() => listRecoveryGrants()));
router.post('/installs/:machineId/recovery-grant',
  recoveryGrantRoute('recovery_grant_issued', issueRecoveryGrant));
router.delete('/installs/:machineId/recovery-grant',
  recoveryGrantRoute('recovery_grant_cancelled', cancelRecoveryGrant));

router.get('/sessions/:id/events', wrap((req) => q.sessionEvents(req.params.id)));

router.get('/health-telemetry', wrap((req) => ingestStats.summary(Math.min(24 * 90, Math.max(1, parseInt(req.query.hours, 10) || 24)))));

router.get('/status', wrap(async () => ({
  ...(await q.systemStatus()),
  ...ingestStatus(),
  retention_days: config.retentionDays,
  timezone: config.tzDisplay,
  anonymize_ip: config.anonymizeIp,
  public_origin: config.publicOrigin,
  glitchtip_issues_url: config.glitchtipIssuesUrl,
})));

// Acciones de mantenimiento desde la pagina Ajustes.
router.post('/maintenance/rollup', wrap(async () => ({ ok: true, rows: await runRollup(90) })));
router.post('/maintenance/purge',  wrap(async () => ({ ok: true, deleted: await purgeOldEvents() })));

module.exports = router;
