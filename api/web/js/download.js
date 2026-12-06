// Botones CSV/JSON de lo que se esta viendo, generados en el navegador.

import { el, toast } from './format.js';

// Misma regla que el CSV del servidor: un valor que empieza como formula se
// neutraliza antes de abrirlo en una hoja de calculo.
function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  const safe = typeof value === 'string' && /^[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function toCsv(rows) {
  const headers = Object.keys(rows[0]);
  return '﻿' + [headers.join(','), ...rows.map((r) => headers.map((h) => csvCell(r[h])).join(','))].join('\n');
}

function save(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  el('a', { href: url, download: name }).click();
  URL.revokeObjectURL(url);
}

// `getName` y `getRows` se evaluan al pulsar: reflejan los filtros del momento.
export function downloadButtons(getName, getRows) {
  return ['csv', 'json'].map((format) => el('button', {
    type: 'button',
    class: 'btn btn-sm',
    onclick: () => {
      const rows = getRows();
      if (!rows.length) return toast('No hay datos con estos filtros', true);
      const text = format === 'csv' ? toCsv(rows) : JSON.stringify(rows, null, 2);
      save(`${getName()}.${format}`, text, format === 'csv' ? 'text/csv' : 'application/json');
    },
  }, `⬇ ${format.toUpperCase()}`));
}
