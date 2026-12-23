// Этап 3 методики: те же эксперименты, что для Attentive Cursor, на собственных
// записях расширения (флажок «Записывать траектории», затем «Экспорт JSON»).
//
//   node tools/replay-own.ts --file webprefetch-ГГГГ-ММ-ДД.json [--experiment ...] [--min-lead 300]
//
// Просмотры воспроизводятся по порядку времени через один экземпляр движка,
// модели дообучаются от просмотра к просмотру.

import { readFileSync } from 'node:fs';
import type { RecordedView } from '../src/index.ts';
import { parseArgs } from './cursor-data.ts';
import { median } from './cursor-replay.ts';
import { traceFromRecord, withoutVerdict } from './own-traces.ts';
import { printReport } from './replay-report.ts';

const args = parseArgs(process.argv.slice(2));
const file = args.get('file');
if (!file) {
  console.error('Укажите экспорт расширения: node tools/replay-own.ts --file webprefetch-….json');
  process.exit(2);
}
const minLeadMs = Number(args.get('min-lead') ?? 300);

const data = JSON.parse(readFileSync(file, 'utf8')) as { exportedAt?: string; traces?: (RecordedView & { load?: { prefetched: boolean; ttfbMs: number }; exit?: { url: string | null; qualifiers: string[] } })[] };
const supported = (data.traces ?? []).filter((r) => r.v === 1 || r.v === 2).sort((a, b) => a.start - b.start);
const skipped = withoutVerdict(supported);
const records = supported.filter((r) => !skipped.has(r));
if (!records.length) {
  console.error('В экспорте нет записей просмотров: включите «Записывать траектории» во всплывающем окне расширения.');
  process.exit(1);
}
// Просмотры без движения курсора (клавиатура, сенсорный экран, переход сразу после загрузки)
// нужны моделям истории, но экспериментам с курсором ничего не дают и лишь размывают знаменатели.
const all = records.map((r, i) => traceFromRecord(r, String(i)));
const traces = all.filter((t) => t.steps.some((s) => s.kind === 'pointer'));

const clicks = traces.filter((t) => t.clicked).length;
const days = new Set(records.map((r) => new Date(r.start).toISOString().slice(0, 10))).size;
const sites = new Set(records.map((r) => r.origin ?? r.url)).size;
const pointerSteps = traces.reduce((n, t) => n + t.steps.filter((s) => s.kind === 'pointer').length, 0);
const withLoad = records.filter((r) => r.load);
const ttfb = (prefetched: boolean) => median(withLoad.filter((r) => r.load!.prefetched === prefetched).map((r) => r.load!.ttfbMs));

console.log(`# Воспроизведение собственных записей\n`);
console.log(`Экспорт: ${file}${data.exportedAt ? ` от ${data.exportedAt.slice(0, 10)}` : ''}`);
console.log(`Записей: ${all.length} за ${days} дн. на ${sites} сайтах; без движения курсора (исключены): ${all.length - traces.length}`);
if (supported.length > records.length) console.log(`Исключены просмотры с неизвестным исходом и ожидание уже нажатой ссылки: ${supported.length - records.length}`);
console.log(`Просмотров с курсором: ${traces.length}; кликом по ссылке закончились ${clicks}; событий курсора: ${pointerSteps}`);
console.log(`Медиана ссылок с геометрией на странице: ${median(traces.map((t) => t.candidates.length))}`);
console.log(
  `Переходов с известной загрузкой: ${withLoad.length}; медиана TTFB — из предзагрузки ${ttfb(true) ?? '—'} мс, без неё ${ttfb(false) ?? '—'} мс\n`,
);

await printReport(traces, { minLeadMs, experiments: (args.get('experiment') ?? 'all').split(',') });
