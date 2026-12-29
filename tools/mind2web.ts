// Обзор выбора ссылок в Mind2Web теми же признаками, что пишет расширение.
//
//   node tools/mind2web.ts train_10.json [ещё файлы] [--json out.json]
//
// Адресов в датасете нет (href вырезан), прокрутка неизвестна: кандидаты — все измеренные ссылки страницы.

import { readFileSync, writeFileSync } from 'node:fs';
import { linkTraits } from '../src/index.ts';
import type { LinkTraits } from '../src/types.ts';
import { parseHtml, type TreeElement } from './html-tree.ts';

interface Task {
  website: string;
  actions: { action_uid: string; raw_html: string; operation: { original_op: string } }[];
}

const args = process.argv.slice(2);
const at = args.indexOf('--json');
const out = at < 0 ? undefined : args.splice(at, 2)[1];
if (!args.length) {
  console.error('Укажите файлы Mind2Web: node tools/mind2web.ts train_10.json');
  process.exit(2);
}

const FEATURES: Record<string, (t: LinkTraits) => boolean> = {
  'область: навигация': (t) => t.area === 'nav',
  'область: шапка': (t) => t.area === 'header',
  'область: основная': (t) => t.area === 'main',
  'область: боковая': (t) => t.area === 'aside',
  'область: подвал': (t) => t.area === 'footer',
  'область не размечена': (t) => t.area === 'none',
  'в списке': (t) => t.siblings > 1,
  'первые три в списке': (t) => t.siblings > 1 && t.position < 3,
  'есть картинка': (t) => t.image,
  'заголовок': (t) => t.heading,
  'в абзаце': (t) => t.paragraph,
  'в таблице': (t) => t.table,
  'в статье': (t) => t.article,
  'без текста': (t) => t.textLength === 0,
  'текст 1–30': (t) => t.textLength > 0 && t.textLength <= 30,
  'текст длиннее 30': (t) => t.textLength > 30,
};

const rectOf = (e: TreeElement): number[] => (e.getAttribute('bounding_box_rect') ?? '').split(',').map(Number);
const measured = (e: TreeElement): boolean => {
  const [x, , width, height] = rectOf(e);
  return width >= 1 && height >= 1 && x + width > 0;
};

const counts = { tasks: 0, actions: 0, clicks: 0, linkClicks: 0, usable: 0, candidates: 0, targetMissing: 0 };
const sites = new Map<string, number>();
/** Для каждого признака — доля у выбранной ссылки и средняя доля у остальных ссылок той же страницы. */
const chosen = new Map<string, number>();
const others = new Map<string, number>();
const add = (map: Map<string, number>, key: string, x: number): void => void map.set(key, (map.get(key) ?? 0) + x);

for (const file of args) {
  for (const task of JSON.parse(readFileSync(file, 'utf8')) as Task[]) {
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
      const rest = elements.filter((e) => e.tagName === 'a' && e !== target && measured(e)).map(linkTraits);
      if (!measured(target) || !rest.length) continue;
      counts.usable += 1;
      counts.candidates += rest.length + 1;
      add(sites, task.website, 1);
      const own = linkTraits(target);
      for (const [name, has] of Object.entries(FEATURES)) {
        add(chosen, name, Number(has(own)));
        add(others, name, rest.filter(has).length / rest.length);
      }
    }
  }
}

const share = (map: Map<string, number>, name: string): number => (map.get(name) ?? 0) / counts.usable;
const features = Object.keys(FEATURES).map((name) => ({ name, chosen: share(chosen, name), others: share(others, name) }));
console.log(`Заданий ${counts.tasks}, действий ${counts.actions}, кликов ${counts.clicks} (цель не найдена у ${counts.targetMissing}), из них по ссылкам ${counts.linkClicks}, пригодно ${counts.usable} на ${sites.size} сайтах; ссылок на странице в среднем ${Math.round(counts.candidates / counts.usable)}\n`);
console.log('| Признак | У выбранной | У остальных |\n|---|---:|---:|');
for (const f of features) console.log(`| ${f.name} | ${(100 * f.chosen).toFixed(0)} % | ${(100 * f.others).toFixed(0)} % |`);
if (out) writeFileSync(out, JSON.stringify({ counts, sites: Object.fromEntries(sites), features }, null, 1));
