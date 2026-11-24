// Разбор набора The Attentive Cursor Dataset (Leiva, Arapakis, 2020) и формат
// файла с восстановленной геометрией страниц. Чистые функции без доступа к диску
// и браузеру — их используют serp-geometry.ts, replay-cursor.ts и тесты.
//
// Набор: https://gitlab.com/iarapakis/the-attentive-cursor-dataset
//   logs/<log_id>.csv  — события evtrack, поля через пробел:
//                        cursor timestamp xpos ypos event xpath attrs extras
//   logs/<log_id>.xml  — размеры экрана, окна и документа, строка браузера
//   participants.tsv   — участник, условие эксперимента, serp_id, log_id
//   serps/<serp_id>.html — снимок страницы поисковой выдачи

/** Событие журнала. Координаты — в системе документа (pageX / pageY). */
export interface CursorEvent {
  ts: number;
  x: number;
  y: number;
  type: string;
  /** Элемент-цель в записи evtrack, например `//*[@id='rso']/div[2]/div/h3/a`. */
  xpath: string;
}

export interface Size {
  width: number;
  height: number;
}

export interface LogMeta {
  window: Size;
  document: Size;
}

export interface Participant {
  userId: string;
  adPosition: string;
  adType: string;
  serpId: string;
  logId: string;
}

/** События, у которых записано положение курсора. */
export const POINTER_EVENTS: ReadonlySet<string> = new Set(['mousemove', 'mouseover', 'mousedown', 'mouseup', 'click']);

/** Разбирает CSV журнала; строки с нечисловым временем отбрасывает, порядок — по времени. */
export function parseLog(text: string): CursorEvent[] {
  const events: CursorEvent[] = [];
  for (const line of text.split(/\r?\n/)) {
    const tokens = line.split(' ');
    if (tokens.length < 6) continue;
    const ts = Number(tokens[1]);
    const x = Number(tokens[2]);
    const y = Number(tokens[3]);
    if (!Number.isFinite(ts) || !Number.isFinite(x) || !Number.isFinite(y)) continue; // в том числе строка заголовка
    // XPath может содержать пробелы; за ним идут два JSON-поля, начинающиеся с «{».
    let end = 6;
    while (end < tokens.length && !tokens[end].startsWith('{')) end++;
    events.push({ ts, x, y, type: tokens[4], xpath: tokens.slice(5, end).join(' ') });
  }
  // Стабильная сортировка: события одного момента (mouseup → click) сохраняют порядок записи.
  return events.sort((a, b) => a.ts - b.ts);
}

function sizeOf(xml: string, tag: string): Size | null {
  const match = new RegExp(`<${tag}>\\s*(\\d+)x(\\d+)\\s*</${tag}>`).exec(xml);
  return match ? { width: Number(match[1]), height: Number(match[2]) } : null;
}

/** Размеры из XML журнала; `null`, если их нет или окно неправдоподобно мало (сбой записи). */
export function parseMeta(xml: string): LogMeta | null {
  const window = sizeOf(xml, 'window');
  const document = sizeOf(xml, 'document');
  if (!window || !document || window.width < 320 || window.height < 200) return null;
  return { window, document };
}

export function parseParticipants(tsv: string): Participant[] {
  const [header, ...rows] = tsv.split(/\r?\n/).filter((line) => line.trim());
  const columns = header.split('\t');
  const at = (name: string): number => {
    const index = columns.indexOf(name);
    if (index < 0) throw new Error(`в participants.tsv нет столбца ${name}`);
    return index;
  };
  const [user, position, type, serp, log] = [at('user_id'), at('ad_position'), at('ad_type'), at('serp_id'), at('log_id')];
  return rows
    .map((row) => row.split('\t'))
    .filter((cells) => cells.length === columns.length)
    .map((cells) => ({ userId: cells[user], adPosition: cells[position], adType: cells[type], serpId: cells[serp], logId: cells[log] }));
}

/** Ширина полосы прокрутки настольных браузеров времён записи набора, px. */
const SCROLLBAR_PX = 17;

/**
 * Ширина области вёрстки, с которой участник видел страницу. Обычно это ширина
 * документа (окно минус полоса прокрутки). Если документ шире окна, страница
 * прокручивалась по горизонтали, и вёрстка шла по ширине окна. У части страниц
 * размер документа записан нулевым — тогда тоже берётся ширина окна.
 */
export function layoutWidth(meta: LogMeta): number {
  const { document, window } = meta;
  return document.width > 0 && document.width <= window.width ? document.width : window.width - SCROLLBAR_PX;
}

/** Условие эксперимента: тип и положение единственного рекламного блока на странице. */
export function conditionOf(p: Pick<Participant, 'adType' | 'adPosition'>): string {
  return `${p.adType}/${p.adPosition}`;
}

/** Ключ вёрстки в файле геометрии: условие эксперимента и ширина области вёрстки. */
export function layoutKey(condition: string, width: number): string {
  return `${condition}@${width}`;
}

// ───────────────────────────── Геометрия страниц ─────────────────────────────

/** Прямоугольник в координатах документа: [x, y, ширина, высота]. */
export type Box = [x: number, y: number, width: number, height: number];

/** Результат отрисовки страницы при одной ширине области вёрстки. */
export interface SerpLayout {
  docHeight: number;
  /** По ссылкам страницы; `null` — ссылка не отображается. */
  anchorBoxes: (Box | null)[];
  /** По элементам из `SerpGeometry.xpaths`; `null` — элемент не найден или не отображается. */
  xpathBoxes: (Box | null)[];
}

export interface SerpGeometry {
  anchors: { href: string; target: string }[];
  /** Все XPath, встреченные в журналах этой страницы. */
  xpaths: string[];
  /** Для каждого XPath: номер ссылки, внутри которой лежит элемент; −1 — вне ссылок; `null` — элемент не найден. */
  xpathAnchor: (number | null)[];
  /** Различающиеся вёрстки страницы. */
  layouts: SerpLayout[];
  /** `layoutKey(условие, ширина)` → номер в `layouts`. */
  layoutIndex: Record<string, number>;
  /**
   * `layoutKey(условие, ширина)` → согласие вёрстки с журналами: [попало, всего] —
   * сколько событий курсора лежат внутри прямоугольника своего элемента.
   */
  fit: Record<string, [inside: number, total: number]>;
}

/** Событие курсора, привязанное к элементу: номер XPath в `SerpGeometry.xpaths`. */
export interface PlacedPoint {
  x: number;
  y: number;
  xpath: number;
}

/**
 * Согласие вёрстки с журналом: сколько событий курсора лежат внутри прямоугольника
 * элемента, который браузер участника назвал целью события (с допуском `tolerance` px).
 * События над ненайденными или скрытыми элементами учитываются как несогласные.
 */
export function agreement(points: readonly PlacedPoint[], boxes: readonly (Box | null)[], tolerance = 2): [inside: number, total: number] {
  let inside = 0;
  for (const p of points) {
    const b = boxes[p.xpath];
    if (!b) continue;
    if (p.x >= b[0] - tolerance && p.x <= b[0] + b[2] + tolerance && p.y >= b[1] - tolerance && p.y <= b[1] + b[3] + tolerance) inside++;
  }
  return [inside, points.length];
}

/** Адрес, относительно которого разрешаются ссылки снимков выдачи. */
export const SERP_ORIGIN = 'https://www.google.com/';

/** Абсолютный адрес ссылки снимка или `null`, если переход по ней не уводит со страницы. */
export function resolveHref(href: string, target = ''): string | null {
  if (target && target !== '_self') return null;
  let url: URL;
  try {
    url = new URL(href, SERP_ORIGIN);
  } catch {
    return null;
  }
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
}

export interface GeometryFile {
  /** Версия браузера, которым отрисованы страницы. */
  browser: string;
  serps: Record<string, SerpGeometry>;
}

/** Параметры командной строки: `--ключ значение`, `--ключ=значение` или флаг `--ключ`. */
export function parseArgs(argv: readonly string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const [key, inline] = argv[i].slice(2).split(/=(.*)/s);
    if (inline !== undefined) args.set(key, inline);
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) args.set(key, argv[++i]);
    else args.set(key, 'true');
  }
  return args;
}
