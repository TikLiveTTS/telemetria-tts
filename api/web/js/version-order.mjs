// Orden de versiones de la app: "1.10.0" > "1.9.0" y, con el mismo numero,
// estable > rc > beta > alpha.
const CHANNEL_RANK = { alpha: 0, beta: 1, rc: 2 };
const STABLE_RANK = 3;

function key(version) {
  const [core, prerelease = ''] = String(version).split('-');
  const [channel, build] = prerelease.split('.');
  const [major, minor, patch] = core.split('.').map(Number);
  const rank = prerelease ? CHANNEL_RANK[channel] ?? 0 : STABLE_RANK;
  return [major, minor, patch, rank, Number(build)].map((n) => n || 0);
}

// Para Array.sort: la mas nueva primero.
export function newestFirst(a, b) {
  const left = key(a);
  const right = key(b);
  const i = left.findIndex((n, index) => n !== right[index]);
  return i === -1 ? 0 : right[i] - left[i];
}
