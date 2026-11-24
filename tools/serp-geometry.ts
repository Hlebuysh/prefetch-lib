// Восстановление геометрии ссылок для набора The Attentive Cursor Dataset.
//
//   node tools/serp-geometry.ts --data <папка набора> [--out <файл.json>] [--chrome <путь>] [--serp <id>]
//
// В журналах набора есть координаты курсора и XPath элемента под ним, но нет
// прямоугольников ссылок — а модели курсора без них работать не могут. Скрипт
// открывает каждый сохранённый снимок выдачи в headless Chrome и записывает:
//   • прямоугольники всех ссылок страницы (в координатах документа);
//   • для каждого XPath из журналов — в какую ссылку он попадает и где находится;
//   • согласие вёрстки с журналами — долю событий курсора внутри своего элемента.
//
// Снимок — не совсем та страница, которую видел участник:
//   1. В эксперименте на странице оставляли один рекламный блок (условие
//      «тип/положение»), а панель вкладок поиска убирали; снимок содержит всё.
//      Лишние блоки скрываются по правилам HIDE — они выведены из журналов:
//      в эти блоки курсор участников не попадает ни разу.
//   2. Сохранённая разметка частично отличается от живой страницы: например,
//      в товарной карусели между карточками на живой странице был пробел, из-за
//      чего последняя карточка переносилась на вторую строку, а в снимке его нет
//      (и наоборот); быстрые ссылки текстового объявления на живой странице
//      шли в столбец, а в снимке — по две в ряд.
//   Поэтому для каждой страницы и условия рисуются все варианты (variantsFor)
//   и выбирается тот, что лучше согласуется с журналами.
// Вёрстка снимается отдельно для каждого условия и каждой ширины области вёрстки.
//
// Снимки — чужие данные, поэтому скрипты страниц отключены, а сеть заглушена:
// страница отрисовывается только из того, что лежит в файле.

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { launchChrome, openPage, waitFor } from './chrome.ts';
import {
  agreement,
  conditionOf,
  layoutKey,
  layoutWidth,
  parseArgs,
  parseLog,
  parseMeta,
  parseParticipants,
  POINTER_EVENTS,
  type Box,
  type GeometryFile,
  type PlacedPoint,
  type SerpGeometry,
  type SerpLayout,
} from './cursor-data.ts';

/** Что скрыто на странице эксперимента. Селекторы блоков выдачи Google 2016–2018 годов. */
const HIDE_ALWAYS = ['#top_nav', '#tadsb', '#bottomads'];
const TOP_PRODUCT_ADS = '#tvcap > :not(#tads)';
const HIDE: Record<string, string[]> = {
  // Товарная реклама над выдачей: текстовые объявления убраны, от их блока остаётся пустая рамка.
  'dd/top-left': ['#tads > *'],
  // Товарная реклама в правой колонке.
  'dd/top-right': [TOP_PRODUCT_ADS, '#tads > *'],
  // Одно (первое) текстовое объявление над выдачей.
  'native/top-left': [TOP_PRODUCT_ADS, '#tads ol > li ~ li'],
};
/** Правая колонка скрывается, если в данном условии курсор не побывал в ней ни в одном журнале. */
const RIGHT_COLUMN = '#rhs_block';

/** Вариант разметки снимка. */
interface Variant {
  /** Вставить пробел между карточками товарной карусели. */
  spaced: boolean;
  /** Поставить быстрые ссылки текстового объявления в столбец. */
  stacked: boolean;
  label: string;
}

/** Варианты для условия: в dd меняется карусель, в native — быстрые ссылки объявления. */
function variantsFor(condition: string): Variant[] {
  if (condition.startsWith('native/')) {
    return [
      { spaced: false, stacked: false, label: '' },
      { spaced: false, stacked: true, label: 'быстрые ссылки в столбец' },
    ];
  }
  return [
    { spaced: false, stacked: false, label: '' },
    { spaced: true, stacked: false, label: 'с пробелами в карусели' },
  ];
}

const args = parseArgs(process.argv.slice(2));
const dataDir = args.get('data');
if (!dataDir) {
  console.error('Укажите папку набора: node tools/serp-geometry.ts --data <папка>');
  process.exit(2);
}
const dataRoot = resolve(dataDir);
const outFile = resolve(args.get('out') ?? join(dirname(dataRoot), `${basename(dataRoot)}-geometry.json`));
const onlySerp = args.get('serp');

// 1. Что измерять: для каждой страницы — условия, ширины вёрстки и события журналов.
interface View {
  height: number; // высота окна (любая из встреченных)
  points: { x: number; y: number; xpath: string }[];
}
interface Plan {
  /** условие → ширина области вёрстки → события. */
  views: Map<string, Map<number, View>>;
}
const plans = new Map<string, Plan>();
const logFiles = new Set(readdirSync(join(dataRoot, 'logs')));
let usedLogs = 0;
for (const p of parseParticipants(readFileSync(join(dataRoot, 'participants.tsv'), 'utf8'))) {
  if (onlySerp && p.serpId !== onlySerp) continue;
  if (!logFiles.has(`${p.logId}.csv`) || !logFiles.has(`${p.logId}.xml`)) continue;
  const meta = parseMeta(readFileSync(join(dataRoot, 'logs', `${p.logId}.xml`), 'utf8'));
  if (!meta) continue;
  const condition = conditionOf(p);
  if (!(condition in HIDE)) throw new Error(`неизвестное условие эксперимента: ${condition}`);
  let plan = plans.get(p.serpId);
  if (!plan) plans.set(p.serpId, (plan = { views: new Map() }));
  let widths = plan.views.get(condition);
  if (!widths) plan.views.set(condition, (widths = new Map()));
  const width = layoutWidth(meta);
  let view = widths.get(width);
  if (!view) widths.set(width, (view = { height: meta.window.height, points: [] }));
  for (const event of parseLog(readFileSync(join(dataRoot, 'logs', `${p.logId}.csv`), 'utf8'))) {
    if (POINTER_EVENTS.has(event.type)) view.points.push({ x: event.x, y: event.y, xpath: event.xpath });
  }
  usedLogs += 1;
}
const viewsTotal = [...plans.values()].reduce((n, plan) => n + [...plan.views.values()].reduce((k, w) => k + w.size, 0), 0);
console.log(`Журналов: ${usedLogs}, страниц: ${plans.size}, сочетаний «страница × условие × ширина»: ${viewsTotal}`);

// 2. Измерение на странице. Функции сериализуются и выполняются в контексте документа.
interface Measured {
  anchors: { href: string; target: string; box: Box | null }[];
  layout: SerpLayout;
  xpathAnchor: (number | null)[];
}

function find(xpath: string): Element | null {
  try {
    const node = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
    return node instanceof Element ? node : null;
  } catch {
    return null; // некорректный XPath в журнале — элемент считается ненайденным
  }
}

/** Для каждого XPath: лежит ли элемент внутри блока `selector`. */
function inside(xpaths: string[], selector: string): boolean[] {
  return xpaths.map((xpath) => find(xpath)?.closest(selector) != null);
}

/** Привести документ к варианту: скрыть блоки `hide`, переставить карусель и быстрые ссылки. */
function prepare(hide: string[], spaced: boolean, stacked: boolean): void {
  const MARK = 'data-wp-hidden';
  for (const el of document.querySelectorAll<HTMLElement>(`[${MARK}]`)) {
    el.style.removeProperty('display');
    el.removeAttribute(MARK);
  }
  for (const selector of hide) {
    for (const el of document.querySelectorAll<HTMLElement>(selector)) {
      el.style.setProperty('display', 'none', 'important');
      el.setAttribute(MARK, '');
    }
  }
  for (const li of document.querySelectorAll<HTMLElement>('#tads ol > li ul > li')) {
    if (stacked) li.style.setProperty('display', 'block', 'important');
    else li.style.removeProperty('display');
  }
  for (const gap of document.querySelectorAll('span[data-wp-gap]')) gap.remove();
  if (spaced) {
    for (const unit of document.querySelectorAll('.pla-unit + .pla-unit')) {
      const gap = document.createElement('span');
      gap.setAttribute('data-wp-gap', '');
      gap.textContent = ' ';
      unit.before(gap);
    }
  }
}

function measure(xpaths: string[]): Measured {
  const box = (el: Element): Box | null => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || getComputedStyle(el).visibility !== 'visible') return null;
    return [Math.round(r.left + scrollX), Math.round(r.top + scrollY), Math.round(r.width), Math.round(r.height)];
  };
  const anchors = [...document.querySelectorAll('a[href]')];
  const index = new Map(anchors.map((a, i) => [a, i]));
  const elements = xpaths.map(find);
  return {
    anchors: anchors.map((a) => ({ href: a.getAttribute('href') ?? '', target: a.getAttribute('target') ?? '', box: box(a) })),
    layout: {
      docHeight: document.documentElement.scrollHeight,
      anchorBoxes: anchors.map(box),
      xpathBoxes: elements.map((el) => (el ? box(el) : null)),
    },
    xpathAnchor: elements.map((el) => {
      if (!el) return null;
      const anchor = el.closest('a[href]');
      return anchor ? index.get(anchor)! : -1;
    }),
  };
}

/** Вызов сериализованной функции на странице; `find` передаётся вместе с ней. */
const call = (fn: Function, ...params: unknown[]): string =>
  `(() => { ${find.toString()}; return (${fn.toString()})(${params.map((p) => JSON.stringify(p)).join(', ')}); })()`;

// 3. Отрисовка.

/**
 * Текст снимка без блоков <noscript>. При включённых скриптах (как у участников)
 * их содержимое не отображается, а при отключённых — отображается и, хуже того,
 * содержит <meta http-equiv="refresh">, уводящий со страницы.
 */
function readSnapshot(serpId: string): string {
  return readFileSync(join(dataRoot, 'serps', `${serpId}.html`), 'utf8').replace(/<noscript\b[\s\S]*?<\/noscript>/gi, '');
}

const chrome = await launchChrome({
  chromePath: args.get('chrome'),
  // Сеть заглушена на уровне разрешения имён; полосы прокрутки не занимают места в вёрстке.
  args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--hide-scrollbars', '--window-size=1366,768'],
});
const result: GeometryFile = { browser: chrome.product, serps: {} };
let insideAll = 0;
let totalAll = 0;
try {
  const page = await openPage(chrome.cdp);
  await page.send('Emulation.setScriptExecutionDisabled', { value: true });
  const frameId: string = (await page.send('Page.getFrameTree')).frameTree.frame.id;
  let done = 0;

  const render = async (width: number, height: number, hide: string[], variant: Variant, xpaths: string[]): Promise<Measured> => {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await waitFor(`ширина ${width}`, () => page.evaluate(`document.documentElement.clientWidth === ${width}`), 5000, 20);
    await page.evaluate(call(prepare, hide, variant.spaced, variant.stacked));
    return page.evaluate(call(measure, xpaths));
  };

  for (const [serpId, plan] of [...plans].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const xpaths = [...new Set([...plan.views.values()].flatMap((w) => [...w.values()].flatMap((v) => v.points.map((p) => p.xpath))))].sort();
    const xpathIndex = new Map(xpaths.map((x, i) => [x, i]));
    const geometry: SerpGeometry = { anchors: [], xpaths, xpathAnchor: [], layouts: [], layoutIndex: {}, fit: {} };
    const seen = new Map<string, number>(); // сериализованная вёрстка → номер
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1349, height: 650, deviceScaleFactor: 1, mobile: false });
    await page.send('Page.setDocumentContent', { frameId, html: readSnapshot(serpId) });
    await waitFor(`загрузка ${serpId}`, () => page.evaluate(`document.readyState === 'complete' && document.querySelector('a[href]') !== null`), 20000, 50);
    const inRight: boolean[] = await page.evaluate(call(inside, xpaths, RIGHT_COLUMN));

    const notes: string[] = [];
    for (const [condition, widths] of [...plan.views].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const views = [...widths].sort((a, b) => a[0] - b[0]);
      const placed = new Map(views.map(([w, v]) => [w, v.points.map((p): PlacedPoint => ({ x: p.x, y: p.y, xpath: xpathIndex.get(p.xpath)! }))]));
      const rightEvents = views.reduce((n, [, v]) => n + v.points.filter((p) => inRight[xpathIndex.get(p.xpath)!]).length, 0);
      const hide = [...HIDE_ALWAYS, ...HIDE[condition], ...(rightEvents === 0 ? [RIGHT_COLUMN] : [])];

      // Выбор варианта разметки: по суммарному согласию на всех ширинах этого условия.
      let best: { variant: Variant; inside: number; measured: Map<number, Measured> } | null = null;
      for (const variant of variantsFor(condition)) {
        const measured = new Map<number, Measured>();
        let insideSum = 0;
        for (const [width, view] of views) {
          const m = await render(width, view.height, hide, variant, xpaths);
          measured.set(width, m);
          insideSum += agreement(placed.get(width)!, m.layout.xpathBoxes)[0];
        }
        if (!best || insideSum > best.inside) best = { variant, inside: insideSum, measured };
      }

      let insideCond = 0;
      let totalCond = 0;
      for (const [width] of views) {
        const m = best!.measured.get(width)!;
        if (!geometry.anchors.length) {
          geometry.anchors = m.anchors.map(({ href, target }) => ({ href, target }));
          geometry.xpathAnchor = m.xpathAnchor;
        }
        const serialized = JSON.stringify(m.layout);
        let index = seen.get(serialized);
        if (index === undefined) {
          index = geometry.layouts.push(m.layout) - 1;
          seen.set(serialized, index);
        }
        const key = layoutKey(condition, width);
        geometry.layoutIndex[key] = index;
        geometry.fit[key] = agreement(placed.get(width)!, m.layout.xpathBoxes);
        insideCond += geometry.fit[key][0];
        totalCond += geometry.fit[key][1];
        done += 1;
      }
      insideAll += insideCond;
      totalAll += totalCond;
      const flags = [rightEvents === 0 ? 'без правой колонки' : '', best!.variant.label].filter(Boolean);
      notes.push(`${condition}${flags.length ? ` (${flags.join(', ')})` : ''} — согласие ${((insideCond / Math.max(1, totalCond)) * 100).toFixed(0)} %`);
    }
    result.serps[serpId] = geometry;
    const resolved = geometry.xpathAnchor.filter((a) => a !== null).length;
    console.log(`${serpId}: ссылок ${geometry.anchors.length}, XPath найдено ${resolved}/${xpaths.length}; ${notes.join('; ')} [${done}/${viewsTotal}]`);
  }
} finally {
  await chrome.close();
}

writeFileSync(outFile, JSON.stringify(result));
console.log(`\nСогласие с журналами в целом: ${((insideAll / Math.max(1, totalAll)) * 100).toFixed(1)} % событий курсора внутри своего элемента`);
console.log(`Геометрия записана: ${outFile}`);
