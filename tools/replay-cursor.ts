// Этап 2 методики: воспроизведение траекторий курсора из The Attentive Cursor Dataset.
//
//   node tools/replay-cursor.ts --data <папка набора> [--geometry <файл.json>] [--min-fit 0.7] [--limit N]
//
// Геометрию ссылок предварительно восстанавливает tools/serp-geometry.ts.
// Вопрос эксперимента: за сколько миллисекунд до клика модель курсора называет
// правильную ссылку и сколько при этом лишних загрузок — по сравнению с
// эвристикой наведения, принятой в браузерах (наведение 200 мс, нажатие).
//
// Просмотры воспроизводятся в хронологическом порядке через один экземпляр
// движка: модели дообучаются от просмотра к просмотру, как в браузере.

import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createPointerPredictor, HoverHeuristicPredictor, MaxCombiner } from '../src/index.ts';
import type { Predictor } from '../src/types.ts';
import { conditionOf, layoutKey, layoutWidth, parseArgs, parseLog, parseMeta, parseParticipants, SERP_ORIGIN, type GeometryFile } from './cursor-data.ts';
import { buildTrace, median, replay, summarizeThresholds, type ReplayResult, type Trace } from './cursor-replay.ts';

const args = parseArgs(process.argv.slice(2));
const dataDir = args.get('data');
if (!dataDir) {
  console.error('Укажите папку набора: node tools/replay-cursor.ts --data <папка>');
  process.exit(2);
}
const dataRoot = resolve(dataDir);
const geometryFile = resolve(args.get('geometry') ?? join(dirname(dataRoot), `${basename(dataRoot)}-geometry.json`));
if (!existsSync(geometryFile)) {
  console.error(`Нет файла геометрии ${geometryFile}: сначала выполните node tools/serp-geometry.ts --data ${dataDir}`);
  process.exit(2);
}
const minFit = Number(args.get('min-fit') ?? 0.7);
const limit = args.has('limit') ? Number(args.get('limit')) : Infinity;
const minLeadMs = Number(args.get('min-lead') ?? 300);

// ───────────────────────────── Трассы ─────────────────────────────

const geometry = JSON.parse(readFileSync(geometryFile, 'utf8')) as GeometryFile;
const skipped = { noLog: 0, badMeta: 0, noGeometry: 0, lowFit: 0 };
const traces: Trace[] = [];
const participants = parseParticipants(readFileSync(join(dataRoot, 'participants.tsv'), 'utf8')).sort((a, b) => (a.logId < b.logId ? -1 : 1));
for (const p of participants) {
  if (traces.length >= limit) break;
  const base = join(dataRoot, 'logs', p.logId);
  if (!existsSync(`${base}.csv`) || !existsSync(`${base}.xml`)) {
    skipped.noLog++;
    continue;
  }
  const meta = parseMeta(readFileSync(`${base}.xml`, 'utf8'));
  if (!meta) {
    skipped.badMeta++;
    continue;
  }
  const serp = geometry.serps[p.serpId];
  const key = layoutKey(conditionOf(p), layoutWidth(meta));
  if (!serp || serp.layoutIndex[key] === undefined) {
    skipped.noGeometry++;
    continue;
  }
  // Согласие вёрстки с журналами по всем участникам с той же шириной окна.
  const [inside, total] = serp.fit[key];
  if (total === 0 || inside / total < minFit) {
    skipped.lowFit++;
    continue;
  }
  const pageUrl = `${SERP_ORIGIN}search?q=${encodeURIComponent(p.serpId)}`;
  traces.push(buildTrace(p.logId, parseLog(readFileSync(`${base}.csv`, 'utf8')), serp, serp.layouts[serp.layoutIndex[key]], pageUrl));
}

const clicks = traces.filter((t) => t.clicked).length;
const pointerSteps = traces.reduce((n, t) => n + t.steps.filter((s) => s.kind === 'pointer').length, 0);
/** Сколько мс курсор находился на цели непосредственно перед кликом. */
const dwellBeforeClick = (t: Trace): number => {
  const click = t.steps.find((s) => s.kind === 'link-click')!;
  let enter = click.ts;
  for (const s of t.steps) {
    if (s === click) break;
    if (s.kind === 'link-hover' && s.url === t.clicked) enter = s.phase === 'enter' ? s.ts : click.ts;
  }
  return click.ts - enter;
};
const dwells = traces.filter((t) => t.clicked).map(dwellBeforeClick);

console.log(`# Воспроизведение траекторий курсора (The Attentive Cursor Dataset)\n`);
console.log(`Геометрия: ${basename(geometryFile)}, отрисована в ${geometry.browser}`);
console.log(
  `Просмотров: ${traces.length} (исключено: нет журнала ${skipped.noLog}, нет размеров окна ${skipped.badMeta}, ` +
    `нет вёрстки ${skipped.noGeometry}, согласие вёрстки с журналом ниже ${Math.round(minFit * 100)} % — ${skipped.lowFit})`,
);
console.log(`Из них закончились кликом по ссылке: ${clicks}; событий курсора: ${pointerSteps}; медиана кандидатов на странице: ${median(traces.map((t) => t.candidates.length))}`);
console.log(
  `Курсор находился на цели перед кликом: медиана ${median(dwells)} мс; не менее 200 мс — в ${dwells.filter((d) => d >= 200).length} из ${clicks} просмотров\n`,
);

// ───────────────────────────── Конфигурации ─────────────────────────────

interface Config {
  name: string;
  predictors: () => Predictor[];
  learn: boolean;
}

const configs: Config[] = [
  { name: 'Эвристика наведения (200 мс / нажатие)', predictors: () => [new HoverHeuristicPredictor()], learn: false },
  { name: 'Эвристика наведения (65 мс / нажатие)', predictors: () => [new HoverHeuristicPredictor({ dwellMs: 65 })], learn: false },
  { name: 'Модель курсора, априорные веса', predictors: () => [createPointerPredictor()], learn: false },
  { name: 'Модель курсора с дообучением', predictors: () => [createPointerPredictor()], learn: true },
  { name: 'Курсор + наведение (максимум), с дообучением', predictors: () => [createPointerPredictor(), new HoverHeuristicPredictor()], learn: true },
];

const runs: { config: Config; result: ReplayResult; ms: number }[] = [];
for (const config of configs) {
  const started = Date.now();
  const result = await replay(traces, { predictors: config.predictors(), combiner: new MaxCombiner(), learn: config.learn });
  runs.push({ config, result, ms: Date.now() - started });
}

// ───────────────────────────── Отчёт ─────────────────────────────

const pct = (x: number): string => `${(x * 100).toFixed(1)} %`;
const ms = (x: number | null): string => (x === null ? '—' : `${Math.round(x)}`);
const table = (head: string[], rows: string[][]): string =>
  [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');

console.log(`## Ранжирование: цель — лучший кандидат перед кликом\n`);
console.log(
  table(
    ['Конфигурация', 'Цель первая в последнем такте', 'Медиана «держит цель первой», мс'],
    runs.map(({ config, result }) => {
      const clicked = result.traces.filter((r) => r.clicked);
      return [config.name, pct(clicked.filter((r) => r.top1AtClick).length / Math.max(1, clicked.length)), ms(median(clicked.flatMap((r) => (r.top1LeadMs === null ? [] : [r.top1LeadMs]))))];
    }),
  ),
);

for (const { config, result } of runs) {
  console.log(`\n## ${config.name}\n`);
  console.log(
    table(
      ['Порог p', 'Полнота', `Полнота, опережение ≥ ${minLeadMs} мс`, 'Медиана опережения, мс', 'Точность', 'Впустую на просмотр'],
      summarizeThresholds(result.traces, result.thresholds, minLeadMs).map((s) => [
        s.threshold.toFixed(1),
        pct(s.recall),
        pct(s.recallUseful),
        ms(s.medianLeadMs),
        pct(s.precision),
        s.wastePerView.toFixed(2),
      ]),
    ),
  );
}

console.log(`\n## Дообучение: точность и полнота при p ≥ 0.5 по четвертям выборки\n`);
const quarters = (result: ReplayResult, k: number): string[] =>
  [0, 1, 2, 3].map((q) => {
    const part = result.traces.slice(Math.floor((q * result.traces.length) / 4), Math.floor(((q + 1) * result.traces.length) / 4));
    const s = summarizeThresholds(part, result.thresholds, minLeadMs)[k];
    return `${pct(s.precision)} / ${pct(s.recall)}`;
  });
const k05 = runs[0].result.thresholds.indexOf(0.5);
console.log(table(['Конфигурация', '1-я', '2-я', '3-я', '4-я'], runs.map(({ config, result }) => [config.name, ...quarters(result, k05)])));

console.log(`\n## Решения политики движка (UtilityPolicy по умолчанию: бережливость 2, канал 10 Мбит/с)\n`);
console.log(
  table(
    ['Конфигурация', 'prefetch', 'Точность', 'Полнота', 'Время прогона, с'],
    runs.map(({ config, result, ms: elapsed }) => [
      config.name,
      String(result.engine.speculations),
      pct(result.engine.precision),
      pct(result.engine.recall),
      (elapsed / 1000).toFixed(1),
    ]),
  ),
);
