import { api, state, withTz, setUnauthorizedHandler } from './api.js';
import { productPage } from './pages/product.js';
import { register, startRouter, renderCurrent, refreshCurrent } from './router.js';
import { initDrawer, closeDrawer } from './drawer.js';
import { initModal } from './modal.js';
import { toast } from './format.js';

import { overviewPage, overviewRefresh } from './pages/overview.js';
import { creatorsPage, creatorsRefresh } from './pages/creators.js';
import { geoPage, geoRefresh } from './pages/geo.js';
import { geoHistoryPage } from './pages/geo-history.js';
import { featuresPage, featureDetailPage, featuresRefresh, featureDetailRefresh } from './pages/features.js';
import { versionsPage, versionsRefresh } from './pages/versions.js';
import { sessionsPage, sessionsRefresh } from './pages/sessions.js';
import { settingsPage } from './pages/settings.js';
import { blockedWordsPage, blockedWordsRefresh } from './pages/blocked-words.js';
import { habitsPage } from './pages/habits.js';
import { activationPage } from './pages/activation.js';
import { newUsersPage, newUsersRefresh } from './pages/new-users.js';
import { installMapPage } from './pages/install-map.js';
import { accountFailuresPage } from './pages/account-failures.js';

const loginEl = () => document.getElementById('login');
const appEl = () => document.getElementById('app');

register('/overview', overviewPage, overviewRefresh);
register('/creators', creatorsPage, creatorsRefresh);
register('/geo', geoPage, geoRefresh);
// Sin refresco: el historial es una foto de 48 h; recargarla cada 60 s moveria el cursor.
register('/geo-history', geoHistoryPage, () => {});
register('/features', featuresPage, featuresRefresh);
register('/features/:param', featureDetailPage, featureDetailRefresh);
register('/versions', versionsPage, versionsRefresh);
register('/sessions', sessionsPage, sessionsRefresh);
register('/blocked-words', blockedWordsPage, blockedWordsRefresh);
// Sin refresco: son agregados de dias; recargarlos cada 60 s solo haria parpadear los graficos.
register('/habits', habitsPage, () => {});
register('/new-users', newUsersPage, newUsersRefresh);
register('/activation', activationPage, () => {});
register('/product', productPage, () => {});
register('/install-map', installMapPage, () => {});
register('/account-failures', accountFailuresPage, () => {});
register('/settings', settingsPage, settingsPage);

function showLogin() {
  closeDrawer();
  appEl().hidden = true;
  loginEl().hidden = false;
  document.getElementById('f-user').focus();
}

function showApp() {
  loginEl().hidden = true;
  appEl().hidden = false;
}

setUnauthorizedHandler(showLogin);

function stampRefresh() {
  document.getElementById('last-refresh').textContent =
    'Actualizado ' + new Date().toLocaleTimeString('es');
}

// fullRefresh reconstruye la vista de cero (login, cambio de ruta).
// dataRefresh solo re-pide los datos y actualiza el DOM existente
// (auto-refresco cada 60s) — sin destruir
// tablas/charts/mapa ni perder foco de busqueda o scroll.
async function fullRefresh() {
  await renderCurrent();
  stampRefresh();
}

let refreshing = false;

async function dataRefresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    await refreshCurrent();
    stampRefresh();
  } catch (_) {
    // El router ya avisó con un toast; "Actualizado" conserva la hora del último éxito.
  } finally {
    refreshing = false;
  }
}

const TIMEZONES = ['America/Guayaquil', 'America/Bogota', 'America/Lima', 'America/Mexico_City',
  'America/Santiago', 'America/Argentina/Buenos_Aires', 'Europe/Madrid', 'UTC'];

// Que paginas no obedecen (del todo) al periodo de la cabecera, y por que.
const PERIOD_NOTES = {
  overview: 'La gráfica de actividad tiene su propio rango y la retención usa 90 días.',
  creators: 'Esta página es histórica: no usa el periodo.',
  geo: 'En vivo y acumulado histórico: no usan el periodo.',
  'geo-history': 'Esta página tiene su propio rango.',
  'install-map': 'Esta página tiene su propio corte de fechas.',
  'new-users': 'Esta página tiene sus propios filtros.',
  sessions: 'La tabla muestra todas las sesiones: no usa el periodo.',
  settings: 'Estado actual del servicio: no usa el periodo.',
  features: 'Totales diarios, cortados en la zona horaria del servidor.',
  product: 'Días completos (sin hoy), cortados en la zona horaria del servidor.',
};

function paintPeriodNote() {
  const page = location.hash.slice(2).split(/[/?]/)[0] || 'overview';
  document.getElementById('period-note').textContent = PERIOD_NOTES[page] || '';
}

function wireFilters() {
  const days = document.getElementById('f-days');
  const tz = document.getElementById('f-tz');
  tz.append(new Option('Zona del servidor', ''), ...TIMEZONES.map((name) => new Option(name, name)));
  days.addEventListener('change', () => { state.days = Number(days.value); fullRefresh(); });
  tz.addEventListener('change', () => { state.tz = tz.value; fullRefresh(); });
  window.addEventListener('hashchange', paintPeriodNote);
  paintPeriodNote();
  // Las descargas son enlaces normales: se les pone la zona al hacer clic.
  document.addEventListener('click', (e) => {
    const link = e.target.closest('a[href^="/api/export/"]');
    if (link) link.setAttribute('href', withTz(link.getAttribute('href')));
  }, true);
}

function wireChrome() {
  wireFilters();
  document.getElementById('btn-logout').addEventListener('click', async () => {
    await api.post('/api/auth/logout').catch(() => {});
    showLogin();
  });

  document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = document.getElementById('login-error');
    errBox.textContent = '';

    try {
      await api.post('/api/auth/login', {
        user: document.getElementById('f-user').value,
        password: document.getElementById('f-pass').value,
      });
      document.getElementById('f-pass').value = '';
      showApp();
      await fullRefresh();
    } catch (err) {
      // El handler global de 401 no debe expulsar del propio login.
      errBox.textContent = err.message === 'unauthorized'
        ? 'Usuario o contrasena incorrectos'
        : err.message;
    }
  });

  // Refresco automatico cada 60 s, solo si la pestana esta visible: no tiene
  // sentido machacar la DB con el panel abierto en segundo plano.
  setInterval(() => {
    if (document.visibilityState === 'visible' && !appEl().hidden) dataRefresh();
  }, 60000);
}

async function boot() {
  initDrawer();
  initModal();
  wireChrome();

  try {
    await api.get('/api/auth/me');
  } catch (_) {
    return showLogin();
  }

  showApp();
  await startRouter();
  stampRefresh();
}

boot().catch((err) => toast(err.message, true));
