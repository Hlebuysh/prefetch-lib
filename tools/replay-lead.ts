// Запас времени предзагрузки по экспорту расширения: в поле и на стенде.
//
//   node tools/replay-lead.ts --file webprefetch-….json [--models markov,pointer] [--thrift 2] [--combiner max] [--initial раньше.json] [--min-pointer 10] [--json out.json]
//
// --initial — экспорт, снятый перед началом записи: его модели становятся начальными.
// --min-pointer — считать показатели только по документам, где курсор побывал в стольких точках (отсев автоматизации); модели видят все записи.
// Настройки берутся из экспорта, аргументы их переопределяют. Печатаются и сохраняются только сводные числа, без адресов.

import { readFileSync, writeFileSync } from 'node:fs';
import { DEFAULT_SETTINGS, MODEL_KEYS, type CombinerKey, type ExportResponse, type Settings } from '../extension/src/shared.ts';
import { replayField } from './field-replay.ts';
import { agreement, collectLeads, overlapping, recordedDecisions, summarizeLeads, withPointer, type LeadDistribution } from './lead.ts';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1]);
const file = args.get('file');
if (!file) {
  console.error('Укажите экспорт расширения: node tools/replay-lead.ts --file webprefetch-….json');
  process.exit(2);
}

const data = JSON.parse(readFileSync(file, 'utf8')) as Partial<ExportResponse>;
const settings: Partial<Settings> = { ...data.settings };
const models = args.get('models')?.split(',');
if (models) {
  const unknown = models.filter((m) => !(MODEL_KEYS as string[]).includes(m));
  if (unknown.length) throw new Error(`неизвестные модели: ${unknown.join(', ')}; есть ${MODEL_KEYS.join(', ')}`);
  settings.models = Object.fromEntries(MODEL_KEYS.map((k) => [k, models.includes(k)])) as Settings['models'];
}
if (args.has('thrift')) settings.thrift = Number(args.get('thrift'));
if (args.has('combiner')) settings.combiner = args.get('combiner') as CombinerKey;

const traces = (data.traces ?? []).filter((t) => t.v === 1 || t.v === 2);
if (!traces.length) {
  console.error('В экспорте нет записей просмотров.');
  process.exit(1);
}

const initial = args.has('initial') ? (JSON.parse(readFileSync(args.get('initial')!, 'utf8')) as ExportResponse).models : undefined;
const { views, decisions, inexact } = await replayField(traces, { settings, initial });
const recorded = recordedDecisions(views);
const minPointer = Number(args.get('min-pointer') ?? 0);
if (!Number.isInteger(minPointer) || minPointer < 0) throw new Error('--min-pointer: нужно целое число не меньше нуля');
const included = withPointer(views, minPointer);
const out = {
  settings: { ...DEFAULT_SETTINGS, ...settings },
  formats: { v1: traces.filter((t) => t.v === 1).length, v2: traces.filter((t) => t.v === 2).length },
  inexact,
  minPointer,
  included: included.size,
  overlapping: overlapping(views),
  agreement: agreement(recorded, decisions),
  field: summarizeLeads(collectLeads(views, recorded, included)),
  stand: summarizeLeads(collectLeads(views, decisions, included)),
};

const pct = (x: number): string => `${(x * 100).toFixed(1)} %`;
const row = (name: string, d: LeadDistribution): string =>
  `| ${[name, d.n, ...(d.quantiles?.map((x) => Math.round(x)) ?? Array<string>(5).fill('—')), ...d.margins.map((m) => `${pct(m.ofHits)} / ${pct(m.ofNavigations)}`)].join(' | ')} |`;

console.log(`Записей: v1 — ${out.formats.v1}, v2 — ${out.formats.v2}; начались до конца какого-либо более раннего просмотра: ${pct(out.overlapping)}`);
if (minPointer) console.log(`Показатели — по документам с курсором (от ${minPointer} точек): ${included.size} просмотров из ${views.length}`);
for (const [title, s] of [['Поле', out.field], ['Стенд', out.stand]] as const) {
  console.log(`\n## ${title}\n`);
  console.log(`Просмотров ${s.views}, исключено без вердикта ${s.excluded}, переходов ${s.navigations}${s.unconfirmed ? ` (не подтверждены ${s.unconfirmed})` : ''}, загрузок ${s.prefetches}, попаданий ${s.hits}; точность ${pct(s.precision)}, полнота ${pct(s.recall)}`);
  if (s.ambiguous) console.log(`Записей v1 без перехода ${s.ambiguous}: отказ от потери наблюдения не отличить, точность может быть занижена`);
  console.log(`Попаданий без нажатия мышью ${s.withoutPress}, решений в момент нажатия или позже ${s.afterPress}\n`);
  console.log('| Запас, мс | Попаданий | 10 % | 25 % | Медиана | 75 % | 90 % | ≥ 200: от попаданий / переходов | ≥ 400 | ≥ 1000 |');
  console.log(`|${'---|'.repeat(10)}`);
  console.log(row('до нажатия', s.toPress));
  console.log(row('до перехода, те же попадания', s.toOutcomePressed));
  console.log(row('до перехода, все', s.toOutcome));
  for (const [name, d] of [['— новый документ', s.toOutcomeDocument], ['— внутри SPA', s.toOutcomeSpa], ['— вид перехода неизвестен', s.toOutcomeUnknown]] as const) {
    if (d.n) console.log(row(name, d));
  }
}
const a = out.agreement;
console.log(`\nСовпадение с полем: записано ${a.recorded}, на стенде ${a.repeated}; то же действие и адрес ${a.sameTarget}, из них в тот же момент ${a.sameMoment}`);
if (inexact) console.log(`Просмотров с потерянным началом документа: ${inexact}`);
if (args.has('json')) writeFileSync(args.get('json')!, JSON.stringify(out, null, 1));
