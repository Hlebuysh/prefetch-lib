// Офлайн-оценка навигационных моделей на журнале сессий.
//
//   node tools/simulate.ts                         — синтетический сайт
//   node tools/simulate.ts --file sessions.txt     — свой журнал
//   параметры: --sessions N  --pages N  --seed N
//
// Формат журнала: одна сессия в строке, идентификаторы страниц через пробел
// (так устроен, например, набор MSNBC.com Anonymous Web Data из репозитория UCI).
//
// Оценка предварительно-последовательная (prequential, «сначала проверь, потом
// обучи»): перед каждым переходом модель предсказывает, предсказание сверяется
// с фактом, и лишь затем переход попадает в обучение. Так каждое наблюдение
// служит тестовым ровно один раз, а кривая качества отражает дообучение
// «на лету» — тот режим, в котором модели работают в браузере.

import { readFileSync } from 'node:fs';
import { MarkovPredictor, seededRandom, type Prediction } from '../src/index.ts';

interface NavModel {
  name: string;
  predict(history: readonly string[]): Prediction[];
  learn(history: readonly string[], next: string): void;
}

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1] ?? '');
const seed = Number(args.get('seed') ?? 1);

// ───────────────────────────── Данные ─────────────────────────────

/**
 * Синтетический пользователь: сайт из `pages` страниц, у каждой 4–7 исходящих
 * ссылок. Выбор следующей страницы на 55 % определяется текущей страницей
 * (закон Ципфа по ссылкам) и на 45 % — парой «предыдущая + текущая», то есть
 * в данных заведомо есть зависимость второго порядка.
 */
function synthetic(sessions: number, pages: number): string[][] {
  const random = seededRandom(seed);
  const pick = (n: number) => Math.floor(random() * n);
  const zipf = (n: number) => {
    const weights = Array.from({ length: n }, (_, i) => 1 / (i + 1));
    let r = random() * weights.reduce((a, b) => a + b, 0);
    for (let i = 0; i < n; i++) if ((r -= weights[i]) <= 0) return i;
    return n - 1;
  };
  const links = Array.from({ length: pages }, (_, p) => {
    const out = new Set<number>();
    while (out.size < 4 + pick(4)) {
      const target = pick(pages);
      if (target !== p) out.add(target);
    }
    return [...out];
  });
  // Для каждой пары (prev, cur) — «любимая» ссылка, не совпадающая с общим лидером.
  const favourite = new Map<string, number>();
  const result: string[][] = [];
  for (let s = 0; s < sessions; s++) {
    const session = [zipf(Math.min(pages, 6))]; // входных страниц немного
    while (random() < 0.82 && session.length < 30) {
      const cur = session[session.length - 1];
      const prev = session[session.length - 2];
      const out = links[cur];
      let next = out[zipf(out.length)];
      if (prev !== undefined && random() < 0.45) {
        const key = `${prev}>${cur}`;
        if (!favourite.has(key)) favourite.set(key, out[1 + pick(out.length - 1)]);
        next = favourite.get(key)!;
      }
      session.push(next);
    }
    if (session.length > 1) result.push(session.map((p) => `/p${p}`));
  }
  return result;
}

function fromFile(path: string): string[][] {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/).filter(Boolean))
    // Подряд идущие повторы — перезагрузки, а не переходы.
    .map((session) => session.filter((p, i) => p !== session[i - 1]))
    .filter((session) => session.length > 1);
}

// ───────────────────────────── Модели ─────────────────────────────

function markov(order: number): NavModel {
  const model = new MarkovPredictor({ order, topK: 10 });
  return {
    name: `Марков, порядок ${order}`,
    predict: (history) => model.predict({ history }),
    learn: (history, next) => model.learnTransition(history, next),
  };
}

/** Базовая линия: самые популярные страницы независимо от контекста. */
function popularity(): NavModel {
  const counts = new Map<string, number>();
  let total = 0;
  return {
    name: 'Популярность (без контекста)',
    predict: (history) =>
      [...counts.entries()]
        .filter(([url]) => url !== history[history.length - 1])
        .map(([url, c]) => ({ url, probability: c / total }))
        .sort((a, b) => b.probability - a.probability)
        .slice(0, 10),
    learn: (_history, next) => {
      counts.set(next, (counts.get(next) ?? 0) + 1);
      total += 1;
    },
  };
}

// ───────────────────────────── Оценка ─────────────────────────────

const THRESHOLDS = [0.1, 0.2, 0.3, 0.5, 0.7];

interface Tally {
  steps: number;
  top1: number;
  top3: number;
  brier: number;
  /** По порогам: число загрузок и число попаданий. */
  fetched: number[];
  hits: number[];
}

function evaluate(model: NavModel, sessions: string[][]): { total: Tally; phases: Tally[] } {
  const blank = (): Tally => ({ steps: 0, top1: 0, top3: 0, brier: 0, fetched: THRESHOLDS.map(() => 0), hits: THRESHOLDS.map(() => 0) });
  const total = blank();
  const phases = [blank(), blank(), blank(), blank()];
  sessions.forEach((session, index) => {
    const phase = phases[Math.min(3, Math.floor((index / sessions.length) * 4))];
    for (let i = 1; i < session.length; i++) {
      const history = session.slice(0, i);
      const actual = session[i];
      const predictions = model.predict(history);
      for (const t of [total, phase]) {
        t.steps += 1;
        if (predictions[0]?.url === actual) t.top1 += 1;
        if (predictions.slice(0, 3).some((p) => p.url === actual)) t.top3 += 1;
        t.brier += (1 - (predictions.find((p) => p.url === actual)?.probability ?? 0)) ** 2;
        THRESHOLDS.forEach((threshold, k) => {
          const chosen = predictions.filter((p) => p.probability >= threshold).slice(0, 3);
          t.fetched[k] += chosen.length;
          if (chosen.some((p) => p.url === actual)) t.hits[k] += 1;
        });
      }
      model.learn(history, actual);
    }
  });
  return { total, phases };
}

// ───────────────────────────── Отчёт ─────────────────────────────

const pct = (a: number, b: number): string => (b > 0 ? `${((a / b) * 100).toFixed(1)} %` : '—');
const table = (head: string[], rows: string[][]): string =>
  [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');

const file = args.get('file');
const sessions = file ? fromFile(file) : synthetic(Number(args.get('sessions') ?? 3000), Number(args.get('pages') ?? 40));
const transitions = sessions.reduce((n, s) => n + s.length - 1, 0);
const results = [popularity(), markov(1), markov(2), markov(3)].map((model) => ({ model, ...evaluate(model, sessions) }));

console.log(`Данные: ${file ?? `синтетика (seed ${seed})`} — сессий: ${sessions.length}, переходов: ${transitions}\n`);

console.log('### Качество ранжирования (вся выборка)\n');
console.log(
  table(
    ['Модель', 'top-1', 'top-3', 'Brier (факт. переход)'],
    results.map(({ model, total }) => [model.name, pct(total.top1, total.steps), pct(total.top3, total.steps), (total.brier / total.steps).toFixed(3)]),
  ),
);

console.log('\n### Дообучение: top-1 по четвертям выборки\n');
console.log(
  table(
    ['Модель', '1-я', '2-я', '3-я', '4-я'],
    results.map(({ model, phases }) => [model.name, ...phases.map((p) => pct(p.top1, p.steps))]),
  ),
);

const best = results[2];
console.log(`\n### Компромисс «точность — полнота» (${best.model.name}; не более 3 загрузок на страницу)\n`);
console.log(
  table(
    ['Порог p', 'Загрузок на переход', 'Точность', 'Полнота', 'Впустую'],
    THRESHOLDS.map((threshold, k) => [
      threshold.toFixed(1),
      (best.total.fetched[k] / best.total.steps).toFixed(2),
      pct(best.total.hits[k], best.total.fetched[k]),
      pct(best.total.hits[k], best.total.steps),
      pct(best.total.fetched[k] - best.total.hits[k], best.total.fetched[k]),
    ]),
  ),
);
