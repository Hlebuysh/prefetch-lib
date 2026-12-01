// Эксперименты над воспроизведёнными просмотрами: общие для набора Attentive Cursor
// (replay-cursor.ts) и для собственных записей расширения (replay-own.ts).
//
// Разделы: models — модели по отдельности; combiners — комбинаторы при равном
// бюджете лишних загрузок (RQ2); thrift — перебор бережливости политики (RQ4);
// preconnect — ссылки на чужие сайты при политике по умолчанию.

import {
  createPointerPredictor,
  ENSEMBLE_ID,
  HedgeCombiner,
  HoverHeuristicPredictor,
  MaxCombiner,
  NoisyOrCombiner,
  StackingCombiner,
  UtilityPolicy,
} from '../src/index.ts';
import type { Combiner, Policy, Predictor } from '../src/index.ts';
import {
  DEFAULT_ECONOMICS,
  FINE_THRESHOLDS,
  median,
  recallAtWaste,
  replay,
  summarizePolicy,
  summarizeThresholds,
  type ReplayResult,
  type Trace,
} from './cursor-replay.ts';

export const EXPERIMENTS = ['models', 'combiners', 'thrift', 'preconnect'] as const;

export interface ReportOptions {
  /** Граница «полезного» опережения, мс. */
  minLeadMs: number;
  /** Какие разделы считать; 'all' — все. */
  experiments: readonly string[];
}

/** Прогнать конфигурации через движок и напечатать таблицы в Markdown. */
export async function printReport(traces: readonly Trace[], options: ReportOptions): Promise<void> {
  const { minLeadMs } = options;
  const clicks = traces.filter((t) => t.clicked).length;

  // ───────────────────────────── Конфигурации ─────────────────────────────

  interface Config {
    name: string;
    predictors: () => Predictor[];
    combiner?: () => Combiner;
    learn: boolean;
  }

  const hover200: Config = { name: 'Наведение 200 мс', predictors: () => [new HoverHeuristicPredictor()], learn: false };
  const hover65: Config = { name: 'Наведение 65 мс', predictors: () => [new HoverHeuristicPredictor({ dwellMs: 65 })], learn: false };
  const pointerPrior: Config = { name: 'Курсор, априорные веса', predictors: () => [createPointerPredictor()], learn: false };
  const pointerLearned: Config = { name: 'Курсор, дообучение', predictors: () => [createPointerPredictor()], learn: true };
  const both = (name: string, combiner: () => Combiner): Config => ({
    name,
    predictors: () => [createPointerPredictor(), new HoverHeuristicPredictor()],
    combiner,
    learn: true,
  });
  const comboMax = both('Курсор + наведение: максимум', () => new MaxCombiner());
  const comboNoisyOr = both('Курсор + наведение: noisy-OR', () => new NoisyOrCombiner());
  const comboHedge = both('Курсор + наведение: Hedge', () => new HedgeCombiner());
  const comboStacking = both('Курсор + наведение: стекинг', () => new StackingCombiner({ predictorIds: ['pointer', 'hover'] }));
  const pointerStacking: Config = {
    name: 'Курсор + стекинг (калибровка)',
    predictors: () => [createPointerPredictor()],
    combiner: () => new StackingCombiner({ predictorIds: ['pointer'] }),
    learn: true,
  };

  interface Run {
    result: ReplayResult;
    combiner: Combiner;
    seconds: number;
  }

  const cache = new Map<string, Run>();
  async function run(config: Config, policy?: { key: string; make: () => Policy }): Promise<Run> {
    const key = `${config.name}|${policy?.key ?? 'default'}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const combiner = config.combiner?.() ?? new MaxCombiner();
    const started = Date.now();
    const result = await replay(traces, { predictors: config.predictors(), combiner, policy: policy?.make(), learn: config.learn, thresholds: FINE_THRESHOLDS });
    const out = { result, combiner, seconds: (Date.now() - started) / 1000 };
    cache.set(key, out);
    return out;
  }

  // ───────────────────────────── Отчёт ─────────────────────────────

  const experiments = new Set(options.experiments);
  const want = (name: string): boolean => experiments.has('all') || experiments.has(name);

  const pct = (x: number): string => `${(x * 100).toFixed(1)} %`;
  const ms = (x: number | null): string => (x === null ? '—' : `${Math.round(x)}`);
  const num = (x: number, digits = 2): string => x.toFixed(digits);
  const table = (head: string[], rows: string[][]): string =>
    [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');

  const SHOWN = [0.1, 0.2, 0.3, 0.5, 0.7];
  const shownIndex = (t: number): number => FINE_THRESHOLDS.findIndex((x) => Math.abs(x - t) < 1e-9);
  const BUDGETS = [0.25, 0.5, 1, 1.5, 2, 3];

  /** Точки «лишние загрузки на просмотр → полнота с полезным опережением» по всем порогам. */
  const curve = (result: ReplayResult) =>
    summarizeThresholds(result.traces, result.thresholds, minLeadMs).map((s) => ({ waste: s.wastePerView, recall: s.recallUseful }));
  const top1Hold = (result: ReplayResult): string =>
    ms(median(result.traces.filter((r) => r.clicked && r.top1LeadMs !== null).map((r) => r.top1LeadMs!)));

  if (want('models')) {
    const configs = [hover200, hover65, pointerPrior, pointerLearned, comboMax];
    const runs = [];
    for (const config of configs) runs.push({ config, ...(await run(config)) });

    console.log(`## 1. Модели по отдельности\n`);
    console.log(`### Ранжирование: цель — лучший кандидат перед кликом\n`);
    console.log(
      table(
        ['Конфигурация', 'Цель первая в последнем такте', 'Медиана «держит цель первой», мс'],
        runs.map(({ config, result }) => {
          const clicked = result.traces.filter((r) => r.clicked);
          return [config.name, pct(clicked.filter((r) => r.top1AtClick).length / Math.max(1, clicked.length)), top1Hold(result)];
        }),
      ),
    );

    for (const { config, result } of runs) {
      console.log(`\n### ${config.name}\n`);
      const all = summarizeThresholds(result.traces, result.thresholds, minLeadMs);
      console.log(
        table(
          ['Порог p', 'Полнота', `Полнота, опережение ≥ ${minLeadMs} мс`, 'Медиана опережения, мс', 'Точность', 'Впустую на просмотр'],
          SHOWN.map((t) => all[shownIndex(t)]).map((s) => [num(s.threshold, 1), pct(s.recall), pct(s.recallUseful), ms(s.medianLeadMs), pct(s.precision), num(s.wastePerView)]),
        ),
      );
    }

    console.log(`\n### Дообучение: точность и полнота при p ≥ 0.5 по четвертям выборки\n`);
    const k05 = shownIndex(0.5);
    const quarters = (result: ReplayResult): string[] =>
      [0, 1, 2, 3].map((q) => {
        const part = result.traces.slice(Math.floor((q * result.traces.length) / 4), Math.floor(((q + 1) * result.traces.length) / 4));
        const s = summarizeThresholds(part, result.thresholds, minLeadMs)[k05];
        return `${pct(s.precision)} / ${pct(s.recall)}`;
      });
    console.log(table(['Конфигурация', '1-я', '2-я', '3-я', '4-я'], runs.map(({ config, result }) => [config.name, ...quarters(result)])));
  }

  if (want('combiners')) {
    const configs = [hover200, pointerLearned, comboMax, comboNoisyOr, comboHedge, comboStacking, pointerStacking];
    const runs = [];
    for (const config of configs) runs.push({ config, ...(await run(config)) });
    console.log(`\n## 2. Комбинаторы (RQ2)\n`);
    console.log(`Полнота с опережением ≥ ${minLeadMs} мс при бюджете лишних загрузок на просмотр (лучший порог, линейная интерполяция между соседними):\n`);
    console.log(
      table(
        ['Конфигурация', ...BUDGETS.map((b) => `≤ ${String(b).replace('.', ',')}`), 'Brier ансамбля', 'Держит цель первой, мс'],
        runs.map(({ config, result }) => [
          config.name,
          ...BUDGETS.map((b) => pct(recallAtWaste(curve(result), b))),
          num(result.engine.models[ENSEMBLE_ID]?.brier ?? NaN, 3),
          top1Hold(result),
        ]),
      ),
    );
    const hedge = runs.find((r) => r.combiner instanceof HedgeCombiner)?.combiner as HedgeCombiner | undefined;
    if (hedge) {
      const shares = Object.entries(hedge.shares()).map(([id, share]) => `${id} ${pct(share)}`);
      console.log(`\nВеса Hedge после прогона: ${shares.join(', ')}`);
    }
  }

  if (want('thrift')) {
    const configs = [hover200, pointerLearned, comboMax, comboStacking];
    const thrifts = [0.5, 1, 2, 4, 8, 16, 32];
    console.log(`\n## 3. Бережливость политики (RQ4)\n`);
    console.log(
      `UtilityPolicy, канал 10 Мбит/с, ограничение same-origin снято. Экономия — опережение, но не больше выигрыша действия ` +
        `(prefetch 400 мс, preconnect 100 мс); лишний трафик — 35 КБ на ненужный документ, 2 КБ на ненужное соединение.\n`,
    );
    for (const config of configs) {
      const rows: string[][] = [];
      for (const thrift of thrifts) {
        const policy = new UtilityPolicy({ thrift, sameOriginOnly: false });
        const { result } = await run(config, { key: `thrift=${thrift}`, make: () => new UtilityPolicy({ thrift, sameOriginOnly: false }) });
        const s = summarizePolicy(result.traces, { ...DEFAULT_ECONOMICS, minLeadMs });
        rows.push([
          String(thrift).replace('.', ','),
          num(policy.threshold('prefetch', {})),
          num(s.prefetchPerView),
          pct(s.prefetchPrecision),
          pct(s.prefetchRecallUseful),
          num(s.wasteKbPerView, 0),
          ms(s.savedMsPerClick),
        ]);
      }
      console.log(`### ${config.name}\n`);
      console.log(table(['k', 'Порог prefetch', 'prefetch на просмотр', 'Точность', `Полнота, ≥ ${minLeadMs} мс`, 'Впустую, КБ/просмотр', 'Экономия, мс/клик'], rows));
      console.log('');
    }
  }

  if (want('preconnect')) {
    const configs = [hover200, pointerLearned, comboMax, comboStacking];
    console.log(`\n## 4. Ссылки на чужие сайты: preconnect по ранним предсказаниям\n`);
    const crossOrigin = traces.filter((t) => t.clicked && new URL(t.clicked).origin !== new URL(t.pageUrl).origin).length;
    console.log(
      `Политика по умолчанию (бережливость 2, same-origin): чужие страницы не загружаются, к их источникам только открывается соединение. ` +
        `Клик по ссылке на чужой сайт — в ${crossOrigin} из ${clicks} просмотров.\n`,
    );
    const rows: string[][] = [];
    for (const config of configs) {
      const { result } = await run(config, { key: 'same-origin', make: () => new UtilityPolicy() });
      const s = summarizePolicy(result.traces, { ...DEFAULT_ECONOMICS, minLeadMs });
      const warmLeads = result.traces.filter((r) => r.clicked && !r.policy.targetSameOrigin && r.policy.warmLeadMs !== null).map((r) => r.policy.warmLeadMs!);
      rows.push([config.name, num(s.preconnectPerView), pct(s.warmRecall), ms(median(warmLeads)), num(s.prefetchPerView), num(s.wasteKbPerView, 0), ms(s.savedMsPerClick)]);
    }
    console.log(
      table(['Конфигурация', 'preconnect на просмотр', 'Соединение с целью готово ≥ 100 мс до клика', 'Медиана опережения, мс', 'prefetch на просмотр', 'Впустую, КБ/просмотр', 'Экономия, мс/клик'], rows),
    );
  }

  console.log(`\nВремя прогонов: ${[...cache.values()].reduce((sum, r) => sum + r.seconds, 0).toFixed(0)} с (${cache.size} прогонов движка)`);
}
