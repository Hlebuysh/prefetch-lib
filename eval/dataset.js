// Датасет навигационных сессий для офлайн-оценки.
//
// Публичные логи навигации по современным SPA/MPA в открытом доступе
// отсутствуют, поэтому стенд работает на двух источниках: синтетическом
// генераторе с управляемыми свойствами (доля переходов, зависящих от двух
// предыдущих страниц; шум; нестационарность) и загрузчике реальных логов
// в формате JSON Lines. Управляемость генератора нужна, чтобы проверять
// не только «какая модель лучше», но и «при каких свойствах трафика».

import { readFileSync } from 'node:fs';

/** Детерминированный ГПСЧ — прогоны должны быть воспроизводимы. */
export function rng(seed = 42) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DEFAULTS = {
  seed: 42,
  pages: 60,
  sessions: 4000,
  avgSessionLength: 6,
  outDegree: 5,
  // Доля переходов, определяемых парой предыдущих страниц, а не одной.
  // Именно на ней проявляется разница между моделью 1-го и переменного порядка.
  secondOrderShare: 0.45,
  // Доля полностью непредсказуемых переходов (закладки, поиск, внешние ссылки).
  noise: 0.12,
  // Нестационарность: доля сессий, после которой предпочтения переходов
  // частично перестраиваются.
  driftAt: 0.6,
  driftStrength: 0.35,
  minBytes: 40 * 1024,
  maxBytes: 1800 * 1024,
};

/** Распределение с тяжёлым хвостом: несколько ссылок собирают основной поток. */
function zipfWeights(n, random) {
  const w = Array.from({ length: n }, (_, i) => 1 / (i + 1) ** 1.2);
  for (let i = w.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [w[i], w[j]] = [w[j], w[i]];
  }
  const sum = w.reduce((a, b) => a + b, 0);
  return w.map((x) => x / sum);
}

function pick(items, weights, random) {
  let r = random();
  for (let i = 0; i < items.length; i++) {
    r -= weights[i];
    if (r <= 0) return items[i];
  }
  return items[items.length - 1];
}

/**
 * Синтетический корпус сессий.
 * @returns {{sessions: string[][], sizes: Map<string, number>, params: object}}
 */
export function generateSessions(options = {}) {
  const p = { ...DEFAULTS, ...options };
  const random = rng(p.seed);
  const urls = Array.from({ length: p.pages }, (_, i) => `/p${i}`);

  const sizes = new Map(
    urls.map((u) => [u, Math.round(p.minBytes + random() * (p.maxBytes - p.minBytes))])
  );

  // Граф переходов 1-го порядка: из каждой страницы — outDegree исходов.
  const first = new Map();
  for (const u of urls) {
    const targets = Array.from({ length: p.outDegree }, () => urls[Math.floor(random() * p.pages)]);
    first.set(u, { targets, weights: zipfWeights(targets.length, random) });
  }

  // Контексты 2-го порядка: пара (prev, cur) ведёт к своему набору исходов.
  // Задаются не для всех пар, а для случайного подмножества — так возникает
  // разреженность, ради работы с которой и нужна модель переменного порядка.
  const second = new Map();
  for (const u of urls) {
    for (const prev of first.get(u).targets) {
      if (random() > 0.5) continue;
      const key = `${u} > ${prev}`;
      const targets = Array.from({ length: 3 }, () => urls[Math.floor(random() * p.pages)]);
      second.set(key, { targets, weights: zipfWeights(targets.length, random) });
    }
  }

  /** Частичная перестройка предпочтений — имитация смены поведения. */
  const drift = () => {
    for (const [, table] of first) {
      if (random() > p.driftStrength) continue;
      table.weights = zipfWeights(table.targets.length, random);
    }
  };

  const sessions = [];
  const driftIndex = Math.floor(p.sessions * p.driftAt);
  for (let s = 0; s < p.sessions; s++) {
    if (s === driftIndex) drift();

    const length = 2 + Math.floor(-Math.log(1 - random()) * (p.avgSessionLength - 2));
    const walk = [urls[Math.floor(random() * p.pages)]];
    for (let i = 1; i < Math.min(length, 40); i++) {
      const cur = walk[i - 1];
      const prev = walk[i - 2];
      let next;
      if (random() < p.noise) {
        next = urls[Math.floor(random() * p.pages)];
      } else {
        const ctx = prev ? second.get(`${prev} > ${cur}`) : null;
        const table = ctx && random() < p.secondOrderShare ? ctx : first.get(cur);
        next = pick(table.targets, table.weights, random);
      }
      walk.push(next);
    }
    sessions.push(walk);
  }

  return { sessions, sizes, params: p };
}

/**
 * Реальные логи в формате JSON Lines: {"session": "...", "url": "...", "ts": 0}.
 * Записи группируются по session и сортируются по ts.
 * @param {string} path
 * @param {number} defaultBytes  размер страницы, если в логе нет поля bytes
 */
export function loadJsonl(path, defaultBytes = 300 * 1024) {
  const grouped = new Map();
  const sizes = new Map();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line);
    if (!rec.url) continue;
    if (!grouped.has(rec.session)) grouped.set(rec.session, []);
    grouped.get(rec.session).push(rec);
    if (!sizes.has(rec.url)) sizes.set(rec.url, rec.bytes ?? defaultBytes);
  }
  const sessions = [...grouped.values()]
    .map((rs) => rs.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0)).map((r) => r.url))
    .filter((s) => s.length >= 2);
  return { sessions, sizes, params: { source: path } };
}
