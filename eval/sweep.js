// Параметрические исследования.
//
// Сводная таблица одного прогона отвечает на вопрос «какая модель лучше»,
// но не на вопрос «при каких условиях». Здесь варьируется один параметр —
// свойство трафика или сетевой профиль — и прослеживается, где проходит
// граница применимости каждой модели.
//
// Запуск:
//   node eval/sweep.js --param=secondOrderShare --values=0,0.3,0.6,0.9
//   node eval/sweep.js --param=noise --values=0,0.1,0.2,0.4
//   node eval/sweep.js --param=sessions --values=500,2000,8000
//   node eval/sweep.js --param=net --values=4g,3g,2g,4g+save,3g+save

import { generateSessions } from './dataset.js';
import { MarkovThreshold, VomThreshold, MarkovUtility, VomUtility } from './models.js';
import { replay, DEFAULT_NET } from './replay.js';

const argv = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? true];
  })
);

const param = argv.param || 'secondOrderShare';
const values = String(argv.values || '0,0.3,0.6,0.9').split(',');
const sessions = Number(argv.sessions ?? 6000);

const NET_PROFILES = {
  '4g': { effectiveType: '4g', rttMs: 100, downlinkMbps: 10, saveData: false },
  '3g': { effectiveType: '3g', rttMs: 270, downlinkMbps: 1.5, saveData: false },
  '2g': { effectiveType: '2g', rttMs: 1400, downlinkMbps: 0.25, saveData: false },
  '4g+save': { effectiveType: '4g', rttMs: 100, downlinkMbps: 10, saveData: true },
  '3g+save': { effectiveType: '3g', rttMs: 270, downlinkMbps: 1.5, saveData: true },
};

const FACTORIES = [
  ['марков-1 + порог', () => new MarkovThreshold(1)],
  ['марков-2 + порог', () => new MarkovThreshold(2)],
  ['VOM + порог', () => new VomThreshold()],
  ['марков-1 + полезность', () => new MarkovUtility(1)],
  ['VOM + полезность', () => new VomUtility()],
];

// Что показывать: для сетевого сюжета важна цена, для свойств трафика — качество.
const METRICS =
  param === 'net'
    ? [['U,мс/шаг', 'netUtilityMsPerStep', 0], ['МБ/шаг', 'mbPerStep', 3]]
    : [['R@1', 'recallAt1', 3], ['R@3', 'recallAt3', 3]];

const pad = (s, w) => String(s).padEnd(w);
const W = 24;

console.log(`Развёртка по параметру: ${param}`);
console.log(`Корпус: ${sessions} сессий; метрики: ${METRICS.map(([t]) => t).join(', ')}\n`);

const header = [pad('модель', W)];
for (const v of values) header.push(pad(`${param}=${v}`, 20));
console.log(header.join(' '));
console.log('-'.repeat(header.join(' ').length));

for (const [name, make] of FACTORIES) {
  const row = [pad(name, W)];
  for (const v of values) {
    const net = param === 'net' ? { ...DEFAULT_NET, ...NET_PROFILES[v] } : DEFAULT_NET;
    const dsOptions = { sessions };
    if (param !== 'net') dsOptions[param] = Number(v);
    const ds = generateSessions(dsOptions);
    const r = replay(ds.sessions, make(), { sizes: ds.sizes, net });
    row.push(pad(METRICS.map(([, k, d]) => r[k].toFixed(d)).join(' / '), 20));
  }
  console.log(row.join(' '));
}
