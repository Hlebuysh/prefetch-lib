// Примеры выбора ссылок из Mind2Web с теми же признаками, что считает расширение.
//
//   node tools/mind2web.ts --out links.jsonl train_10.json [ещё файлы]
//
// Строка результата — один клик по ссылке: сайт, номер выбранной и признаки всех ссылок того же экрана.
// Прокрутка в датасете неизвестна. Экраном считается полоса страницы высотой 720 px, куда попала
// выбранная ссылка; границы полос не зависят от выбора, иначе положение на экране выдавало бы ответ.
// Адресов нет (href вырезан), поэтому `sameOrigin` не определён и у всех одинаков.

import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import { linkGeometryExtractor } from '../src/predictors/link-geometry.ts';
import { TelemetryBus, linkTraits } from '../src/index.ts';
import type { LinkCandidate } from '../src/types.ts';
import { packTraits } from '../src/recording/trace.ts';
import { parseHtml, type TreeElement } from './html-tree.ts';

const VIEWPORT = { width: 1280, height: 720 };

interface Task {
  annotation_id: string;
  website: string;
  domain: string;
  actions: { action_uid: string; raw_html: string; operation: { original_op: string } }[];
}

/** Файлы до 650 МБ не помещаются в одну строку JS, поэтому массив разбирается по одному заданию. */
function* tasksOf(file: string): Generator<Task> {
  const bytes = readFileSync(file);
  const [quote, escape, open, close] = [...'"\\{}'].map((c) => c.charCodeAt(0));
  let depth = 0;
  let start = 0;
  let text = false;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (text) {
      if (b === escape) i += 1;
      else if (b === quote) text = false;
    } else if (b === quote) text = true;
    else if (b === open && depth++ === 0) start = i;
    else if (b === close && --depth === 0) yield JSON.parse(bytes.toString('utf8', start, i + 1)) as Task;
  }
}

interface Box { x: number; y: number; width: number; height: number }

function boxOf(e: TreeElement): Box | null {
  const [x, y, width, height] = (e.getAttribute('bounding_box_rect') ?? '').split(',').map(Number);
  const cx = x + width / 2;
  return width >= 1 && height >= 1 && cx >= 0 && cx <= VIEWPORT.width ? { x, y, width, height } : null;
}

const screenOf = (b: Box): number => Math.floor((b.y + b.height / 2) / VIEWPORT.height);

const args = process.argv.slice(2);
const at = args.indexOf('--out');
const out = at < 0 ? undefined : args.splice(at, 2)[1];
if (!out || !args.length) {
  console.error('Укажите файлы Mind2Web: node tools/mind2web.ts --out links.jsonl train_10.json');
  process.exit(2);
}

const counts = { tasks: 0, actions: 0, clicks: 0, targetMissing: 0, linkClicks: 0, unmeasured: 0, alone: 0, examples: 0 };
const telemetry = new TelemetryBus();
const file = openSync(out, 'w');
for (const name of args) for (const task of tasksOf(name)) {
  counts.tasks += 1;
  for (const action of task.actions) {
    counts.actions += 1;
    if (action.operation.original_op !== 'CLICK') continue;
    counts.clicks += 1;
    const { elements } = parseHtml(action.raw_html);
    let target: TreeElement | null | undefined = elements.find((e) => e.getAttribute('data_pw_testid_buckeye') === action.action_uid);
    if (!target) counts.targetMissing += 1;
    while (target && target.tagName !== 'a') target = target.parentElement;
    if (!target) continue;
    counts.linkClicks += 1;
    const box = boxOf(target);
    if (!box) {
      counts.unmeasured += 1;
      continue;
    }
    const screen = screenOf(box);
    const links = elements.flatMap((e) => {
      const b = e.tagName === 'a' ? boxOf(e) : null;
      return b && screenOf(b) === screen ? [{ e, b }] : [];
    });
    if (links.length < 2) {
      counts.alone += 1;
      continue;
    }
    const candidates = links.map(({ b }, i): LinkCandidate => ({ url: String(i), rect: { ...b, y: b.y - screen * VIEWPORT.height }, inViewport: true, sameOrigin: true }));
    const ctx = { now: 0, url: '', history: [], dwellMs: 0, viewport: VIEWPORT, candidates, telemetry };
    const shared = linkGeometryExtractor.prepare(ctx)!;
    counts.examples += 1;
    writeSync(file, `${JSON.stringify({
      site: task.website,
      domain: task.domain,
      task: task.annotation_id,
      screen,
      target: links.findIndex(({ e }) => e === target),
      geometry: candidates.map((c) => linkGeometryExtractor.extract(c, ctx, shared)!.map((x) => Math.round(x * 1e4) / 1e4)),
      traits: links.map(({ e }) => packTraits(linkTraits(e))),
    })}\n`);
  }
}
closeSync(file);
console.log(JSON.stringify(counts));
