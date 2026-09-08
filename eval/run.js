// Сравнительный прогон моделей префетчинга.
//
// Запуск:
//   node eval/run.js                       синтетический корпус, сеть 4g
//   node eval/run.js --net=3g --save-data   другие сетевые условия
//   node eval/run.js --mode=holdout         обучение/замер на разных сессиях
//   node eval/run.js --log=path.jsonl       реальный лог навигации
//   node eval/run.js --json=results.json    выгрузка результатов

import { writeFileSync } from 'node:fs';
import { generateSessions, loadJsonl } from './dataset.js';
import { defaultModels } from './models.js';
import { replay, DEFAULT_NET } from './replay.js';
import { readNetworkContext } from '../src/utility.js';

const argv = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? true];
  })
);

const NET_PROFILES = {
  '4g': { effectiveType: '4g', rttMs: 100, downlinkMbps: 10 },
  '3g': { effectiveType: '3g', rttMs: 270, downlinkMbps: 1.5 },
  '2g': { effectiveType: '2g', rttMs: 1400, downlinkMbps: 0.25 },
};

const net = {
  ...DEFAULT_NET,
  ...(NET_PROFILES[argv.net] || {}),
  saveData: Boolean(argv['save-data']),
};

const dataset = argv.log
  ? loadJsonl(argv.log)
  : generateSessions({
      seed: Number(argv.seed ?? 42),
      sessions: Number(argv.sessions ?? 6000),
    });

const COLUMNS = [
  ['модель', 'name', (v) => v, 34],
  ['precision', 'precision', (v) => v.toFixed(3), 10],
  ['hit ratio', 'hitRatio', (v) => v.toFixed(3), 10],
  ['waste', 'wasteRatio', (v) => v.toFixed(3), 8],
  ['R@1', 'recallAt1', (v) => v.toFixed(3), 7],
  ['R@3', 'recallAt3', (v) => v.toFixed(3), 7],
  ['МБ/шаг', 'mbPerStep', (v) => v.toFixed(3), 8],
  ['выигрыш,мс', 'latencySavedMsPerStep', (v) => v.toFixed(0), 11],
  ['U,мс/шаг', 'netUtilityMsPerStep', (v) => v.toFixed(0), 10],
  ['состояний', 'states', (v) => String(v), 10],
  ['мкс/шаг', 'predictTimeUsPerStep', (v) => v.toFixed(1), 9],
];

const pad = (s, w) => String(s).padEnd(w);
const table = (rows) => {
  const head = COLUMNS.map(([t, , , w]) => pad(t, w)).join(' ');
  const line = '-'.repeat(head.length);
  const body = rows.map((r) => COLUMNS.map(([, k, f, w]) => pad(f(r[k]), w)).join(' '));
  return [head, line, ...body].join('\n');
};

const mode = argv.mode === 'holdout' ? 'holdout' : 'prequential';
const factories = defaultModels();

// Прогрев: без него первая по порядку модель платит за компиляцию кода
// стенда, и колонка мкс/шаг сравнивает не модели, а порядок их запуска.
const warmup = dataset.sessions.slice(0, Math.min(300, dataset.sessions.length));
for (const make of factories) replay(warmup, make(), { sizes: dataset.sizes, net, mode });

const results = factories.map((make) =>
  replay(dataset.sessions, make(), { sizes: dataset.sizes, net, mode })
);

console.log(`Корпус: ${dataset.sessions.length} сессий, ${dataset.sizes.size} страниц`);
console.log(`Режим: ${mode}; сеть: ${net.effectiveType}${net.saveData ? ' + save-data' : ''}\n`);
console.log(table(results));

if (argv.json) {
  writeFileSync(argv.json, JSON.stringify({ net, mode, dataset: dataset.params, results }, null, 2));
  console.log(`\nРезультаты сохранены: ${argv.json}`);
}
