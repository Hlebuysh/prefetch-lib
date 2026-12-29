import type { AbsenceReason, CandidateSource, Environment, Feedback, LinkArea, LinkCandidate, LinkTraits, SpeculationAction, TelemetryEvent, TelemetryKind, TelemetryMap } from '../types.ts';
import type { EngineEvents, ViewReport } from '../core/engine.ts';

/**
 * Запись просмотров страниц для офлайн-анализа.
 *
 * Обучающие примеры, которые движок отдаёт в обратную связь, прорежены
 * (несколько последних тактов и выборка отрицательных примеров) и содержат
 * признаки только тех моделей, что работали в момент записи. Для сравнения
 * моделей, комбинаторов и политик задним числом нужна сама траектория:
 * курсор, геометрия ссылок, наведения, клики и исход. Её и сохраняет
 * TraceRecorder — в формате, который воспроизводят инструменты из tools/.
 *
 * Модуль не обращается к DOM: положение прокрутки, размер окна и состояние
 * сети передаются функциями, поэтому запись работает и в тестах.
 */

/**
 * Шаг записи. Время — мс от начала просмотра, координаты — в системе документа.
 * `element` — номер в `RecordedView.elements`. Отрицательное время — события между
 * кликом, завершившим прошлый просмотр, и открытием этого: они тоже влияют на решения.
 */
export type RecordedStep =
  | ['p', t: number, x: number, y: number] // курсор
  | ['s', t: number, y: number] // прокрутка
  | ['h', t: number, link: number, enter: 0 | 1, element?: number] // наведение на ссылку / уход с неё
  | ['d', t: number, link: number, element?: number] // нажатие на ссылке
  | ['c', t: number, link: number, element?: number] // клик по ссылке
  | ['o', t: number, link: number, element?: number] // ссылка открыта в другой вкладке
  | ['l', t: number, phase: 'visible' | 'hidden' | 'pagehide']; // видимость вкладки, уход со страницы

export interface RecordedLink {
  url: string;
  /** Хеш источника ссылки; заполняется при обезличивании. */
  origin?: string;
  sameOrigin: boolean;
  /** Прямоугольник в координатах документа при первом измерении; `null` — не измерялась. */
  rect: [x: number, y: number, width: number, height: number] | null;
}

/**
 * Изменение набора ссылок, замеченное на такте (не точный момент изменения DOM):
 * элемент появился или сдвинулся либо пропал. `fixed` = 1 — ссылка закреплена
 * на экране, и её координаты даны в системе вьюпорта, иначе — документа.
 * `renamed` — у ссылки сменился адрес; следующая запись описывает её же на том же
 * месте списка. Порядок ссылок влияет на выборку обучающих примеров.
 */
export type RecordedLayout =
  | [t: number, element: number, x: number, y: number, width: number, height: number, fixed: 0 | 1]
  | [t: number, element: number, absence: AbsenceReason | 'renamed' | 'unknown'];

/**
 * Место ссылки в структуре страницы, замеченное на такте; записывается при изменении.
 * `flags` — сумма по `TRAIT_FLAGS`.
 */
export type RecordedTraits = [t: number, element: number, area: LinkArea, position: number, siblings: number, textLength: number, flags: number];

export const TRAIT_FLAGS = { image: 1, heading: 2, paragraph: 4, table: 8, article: 16 } as const;
const FLAG_NAMES = Object.keys(TRAIT_FLAGS) as (keyof typeof TRAIT_FLAGS)[];

export function packTraits(t: LinkTraits): [LinkArea, number, number, number, number] {
  return [t.area, t.position, t.siblings, t.textLength, FLAG_NAMES.reduce((sum, name) => sum + (t[name] ? TRAIT_FLAGS[name] : 0), 0)];
}

export function unpackTraits([, , area, position, siblings, textLength, flags]: RecordedTraits): LinkTraits {
  const has = (name: keyof typeof TRAIT_FLAGS): boolean => (flags & TRAIT_FLAGS[name]) !== 0;
  return { area, position, siblings, textLength, image: has('image'), heading: has('heading'), paragraph: has('paragraph'), table: has('table'), article: has('article') };
}

export interface RecordedConditions {
  t: number;
  viewport: [width: number, height: number];
  env?: Omit<Environment, 'pageUrl'>;
}

/**
 * Чем закончился клик: `spa` — адрес сменился на нажатый, `spa-other` — на другой,
 * `stayed` — за секунду перехода не было. Последнее не означает отказ: медленная
 * загрузка выглядит так же, и её покажет исход следующего просмотра.
 */
export type ViewResult = 'spa' | 'spa-other' | 'stayed';

/** Версия 1 содержит только обязательные поля; `kind` исхода и всё необязательное появились в версии 2. */
export interface RecordedView {
  v: 1 | 2;
  /** Случайный номер документа и порядковый номер просмотра в нём. */
  doc?: string;
  seq?: number;
  cause?: ViewReport['cause'];
  url: string;
  /** Хеш источника страницы; заполняется при обезличивании. */
  origin?: string;
  /** Предыдущие страницы вкладки, от старых к новым. */
  trail: string[];
  /** Абсолютное время начала просмотра, мс. */
  start: number;
  viewport: [width: number, height: number];
  env?: Omit<Environment, 'pageUrl'>;
  links: RecordedLink[];
  steps: RecordedStep[];
  /** Элементы-ссылки: номер адреса в `links` для каждого. */
  elements?: number[];
  layout?: RecordedLayout[];
  /** С версии расширения 0.4.0. */
  traits?: RecordedTraits[];
  /** Прокрутка в моменты замеров: переводит координаты документа обратно в экранные. */
  offsets?: [t: number, x: number, y: number][];
  /** Такты движка: время и число шагов `steps`, случившихся до такта. */
  rounds?: [t: number, steps: number][];
  /** Сколько шагов и тактов случилось до открытия просмотра: в одну миллисекунду порядок по времени не виден. */
  before?: [steps: number, rounds: number];
  /** Изменения условий; начальные — в `viewport` и `env`. */
  conditions?: RecordedConditions[];
  /** Решения политики: время, ссылка, действие, вероятность. */
  decisions: [t: number, link: number, action: SpeculationAction, probability: number][];
  /**
   * Исход: переход по ссылке страницы (`link` ≥ 0), иной переход (`link` = −1) или уход (`url` = null).
   * `kind`: `click` — клик, переход ещё не подтверждён; `navigation` — адрес сменился без клика по ссылке;
   * `unknown` — документ закрыт, причина странице неизвестна, и считать это отказом от ссылок нельзя.
   */
  outcome: { t: number; url: string | null; link: number; kind?: 'click' | 'navigation' | 'unknown'; type?: TelemetryMap['navigation']['type'] };
  result?: ViewResult;
  /** Запись обрезана по `maxSteps`. */
  truncated?: boolean;
}

export interface TraceRecorderOptions {
  /** Куда отдавать завершённый просмотр. */
  onRecord: (view: RecordedView) => void;
  /** Чем закончился клик, завершивший уже отданный просмотр. */
  onResult?: (doc: string, seq: number, result: ViewResult) => void;
  /** Текущее смещение прокрутки [x, y]; по умолчанию — из телеметрии прокрутки. */
  scroll?: () => [number, number];
  viewport?: () => { width: number; height: number };
  environment?: () => Omit<Environment, 'pageUrl'>;
  /** Не больше стольких шагов на просмотр (защита от бесконечных страниц). */
  maxSteps?: number;
  /** Не больше стольких ссылок на просмотр. */
  maxLinks?: number;
}

/** Виды телеметрии, которые нужны записи. */
export const RECORDED_TELEMETRY: readonly TelemetryKind[] = ['pointer', 'scroll', 'link-hover', 'link-press', 'link-click', 'link-open'];

type ViewV2 = RecordedView & Required<Pick<RecordedView, 'doc' | 'seq' | 'elements' | 'layout' | 'traits' | 'offsets' | 'rounds' | 'conditions'>>;

interface ElementState {
  index: number;
  doc: RectTuple;
  screen: RectTuple;
  fixed: 0 | 1;
  traits?: string;
}

type RectTuple = [number, number, number, number];

interface Draft {
  view: ViewV2;
  index: Map<string, number>;
  /** Номер элемента в документе → номер в `view.elements`. */
  elements: Map<string, number>;
  present: Map<string, ElementState>;
  collected?: readonly LinkCandidate[];
  conditions: string;
}

export class TraceRecorder {
  private readonly options: TraceRecorderOptions;
  private readonly maxSteps: number;
  private readonly maxLinks: number;
  readonly doc = randomId();
  private seq = 0;
  /** Текущий просмотр либо, до открытия следующего, события после клика. */
  private current: Draft | null = null;
  private open = false;
  private lastEvent?: TelemetryEvent;
  private clicked: { seq: number; url: string } | null = null;
  private scrollY = 0;
  private source?: CandidateSource;
  /** Последний сбор ссылок; источник может вернуть его повторно из кеша. */
  private measured?: { candidates: readonly LinkCandidate[]; offset: [number, number] };
  private pending = false;

  constructor(options: TraceRecorderOptions) {
    this.options = options;
    this.maxSteps = options.maxSteps ?? 20_000;
    this.maxLinks = options.maxLinks ?? 2_000;
  }

  /** Подключиться к событиям движка; возвращает функцию отключения. */
  attach(engine: { on<K extends keyof EngineEvents>(type: K, listener: (payload: EngineEvents[K]) => void): () => void }): () => void {
    const off = [
      engine.on('telemetry', (event) => this.onTelemetry(event)),
      engine.on('view', (view) => this.onView(view)),
      engine.on('round', (report) => {
        const draft = this.current;
        if (!draft) return;
        const t = report.ts - draft.view.start;
        this.onRound(draft, t);
        for (const d of report.decisions) {
          const link = this.link(draft, d.url);
          if (link >= 0) draft.view.decisions.push([t, link, d.action, round3(d.probability)]);
        }
      }),
      engine.on('feedback', (feedback) => this.onFeedback(feedback)),
    ];
    return () => off.forEach((fn) => fn());
  }

  /** Обёртка над источником кандидатов: запоминает геометрию измеренных ссылок. */
  wrap(source: CandidateSource): CandidateSource {
    this.source = source;
    return {
      start: () => source.start?.(),
      stop: () => source.stop?.(),
      absence: (element) => source.absence?.(element),
      collect: (): LinkCandidate[] => {
        const candidates = source.collect();
        if (candidates !== this.measured?.candidates) this.measured = { candidates, offset: this.offset() };
        this.pending = true;
        return candidates;
      },
    };
  }

  private offset(): [number, number] {
    return this.options.scroll?.() ?? [0, this.scrollY];
  }

  private onView(report: ViewReport): void {
    if (this.clicked) {
      const { seq, url } = this.clicked;
      this.clicked = null;
      this.options.onResult?.(this.doc, seq, report.cause === 'reopen' ? 'stayed' : report.url === url ? 'spa' : 'spa-other');
    }
    const draft = this.open || !this.current ? this.draft(report.url, report.ts) : this.current;
    const { view } = draft;
    const shift = report.ts - view.start;
    for (const step of view.steps) step[1] -= shift;
    for (const list of [view.layout, view.traits, view.offsets, view.rounds]) for (const entry of list) entry[0] -= shift;
    for (const entry of view.conditions) entry.t -= shift;
    for (const link of view.links) link.sameOrigin = sameOriginOf(link.url, report.url);
    Object.assign(view, { before: [view.steps.length, view.rounds.length], url: report.url, trail: [...report.trail], start: report.ts, seq: this.seq++, cause: report.cause });
    this.current = draft;
    this.open = true;
  }

  private draft(url: string, ts: number): Draft {
    const conditions = this.conditions();
    return {
      view: {
        v: 2,
        doc: this.doc,
        seq: -1,
        url,
        trail: [],
        start: ts,
        ...conditions,
        links: [],
        steps: [],
        elements: [],
        layout: [],
        traits: [],
        offsets: [],
        rounds: [],
        conditions: [],
        decisions: [],
        outcome: { t: 0, url: null, link: -1 },
      },
      index: new Map(),
      elements: new Map(),
      present: new Map(),
      conditions: JSON.stringify(conditions),
    };
  }

  private conditions(): Omit<RecordedConditions, 't'> {
    const viewport = this.options.viewport?.() ?? { width: 0, height: 0 };
    return { viewport: [viewport.width, viewport.height], env: this.options.environment?.() };
  }

  private onRound(draft: Draft, t: number): void {
    const conditions = this.conditions();
    const key = JSON.stringify(conditions);
    if (key !== draft.conditions) {
      draft.conditions = key;
      this.append(draft, draft.view.conditions, { t, ...conditions });
    }
    if (this.pending && this.measured) this.onLinks(draft, t, this.measured.candidates, this.measured.offset);
    this.pending = false;
    this.append(draft, draft.view.rounds, [t, draft.view.steps.length]);
  }

  private onLinks(draft: Draft, t: number, candidates: readonly LinkCandidate[], [sx, sy]: [number, number]): void {
    if (draft.collected === candidates) return;
    draft.collected = candidates;
    this.moveTo(draft, t, sx, sy);
    const gone = new Set(draft.present.keys());
    for (const c of candidates) {
      if (!c.rect) continue;
      const link = this.link(draft, c.url, c.sameOrigin);
      if (link < 0) continue;
      const { x, y, width, height } = c.rect;
      const screen: RectTuple = [tenth(x), tenth(y), tenth(width), tenth(height)];
      const doc: RectTuple = [tenth(x + sx), tenth(y + sy), screen[2], screen[3]];
      draft.view.links[link].rect ??= doc;

      const id = elementKey(c.element, c.url);
      const element = this.element(draft, id, link);
      gone.delete(id);
      let before = draft.present.get(id);
      if (before && before.index !== element) {
        this.append(draft, draft.view.layout, [t, before.index, 'renamed']);
        before = undefined;
      }
      const traits = c.traits && packTraits(c.traits);
      const key = traits?.join();
      if (traits && key !== before?.traits) this.append(draft, draft.view.traits, [t, element, ...traits]);
      if (before) before.traits = key;
      if (before && close(before.fixed ? before.screen : before.doc, before.fixed ? screen : doc)) continue;
      const fixed = before && close(before.screen, screen) ? 1 : 0;
      draft.present.set(id, { index: element, doc, screen, fixed, traits: key });
      this.append(draft, draft.view.layout, [t, element, ...(fixed ? screen : doc), fixed]);
    }
    for (const id of gone) {
      const { index } = draft.present.get(id)!;
      draft.present.delete(id);
      const reason = (id[0] === '#' ? this.source?.absence?.(Number(id.slice(1))) : undefined) ?? 'unknown';
      this.append(draft, draft.view.layout, [t, index, reason]);
    }
  }

  private moveTo(draft: Draft, t: number, x: number, y: number): void {
    const last = draft.view.offsets.at(-1);
    if (last ? last[1] !== x || last[2] !== y : x !== 0 || y !== 0) this.append(draft, draft.view.offsets, [t, x, y]);
  }

  private element(draft: Draft, id: string, link: number): number {
    let element = draft.elements.get(id);
    if (element === undefined || draft.view.elements[element] !== link) {
      element = draft.view.elements.push(link) - 1;
      draft.elements.set(id, element);
    }
    return element;
  }

  /** Номер ссылки в записи (добавляет новую); −1 — превышен лимит ссылок. */
  private link(draft: Draft, url: string, sameOrigin?: boolean): number {
    const known = draft.index.get(url);
    if (known !== undefined) {
      if (sameOrigin !== undefined) draft.view.links[known].sameOrigin = sameOrigin;
      return known;
    }
    if (draft.view.links.length >= this.maxLinks) return -1;
    const index = draft.view.links.push({ url, sameOrigin: sameOrigin ?? sameOriginOf(url, draft.view.url), rect: null }) - 1;
    draft.index.set(url, index);
    return index;
  }

  private append<T>(draft: Draft, list: T[], item: T): void {
    if (list.length < this.maxSteps) list.push(item);
    else draft.view.truncated = true;
  }

  private onTelemetry(event: TelemetryEvent): void {
    this.lastEvent = event;
    if (event.kind === 'scroll') this.scrollY = event.data.y;
    // Документ выгружается: следующий просмотр (возврат из bfcache) уже не результат клика.
    if (event.kind === 'lifecycle' && event.data.phase === 'pagehide') this.clicked = null;
    const draft = this.current;
    if (!draft) return;
    const { view } = draft;
    const t = event.ts - view.start;
    switch (event.kind) {
      case 'pointer': {
        const [sx, sy] = this.offset();
        this.moveTo(draft, t, sx, sy);
        this.append(draft, view.steps, ['p', t, tenth(event.data.x + sx), tenth(event.data.y + sy)]);
        break;
      }
      case 'scroll':
        this.append(draft, view.steps, ['s', t, Math.round(event.data.y)]);
        break;
      case 'lifecycle':
        this.append(draft, view.steps, ['l', t, event.data.phase]);
        break;
      case 'link-hover':
      case 'link-press':
      case 'link-click':
      case 'link-open': {
        const link = this.link(draft, event.data.url);
        if (link < 0) break;
        const { element: raw } = event.data;
        const element: [] | [number] = raw === undefined ? [] : [this.element(draft, elementKey(raw, event.data.url), link)];
        if (event.kind === 'link-hover') this.append(draft, view.steps, ['h', t, link, event.data.phase === 'enter' ? 1 : 0, ...element]);
        else this.append(draft, view.steps, [STEP_CODES[event.kind], t, link, ...element]);
        break;
      }
    }
  }

  private onFeedback({ outcome }: Feedback): void {
    const draft = this.current;
    if (!draft || !this.open) return;
    const { view } = draft;
    const by = this.lastEvent;
    view.outcome = {
      t: Math.max(0, outcome.ts - view.start),
      url: outcome.url,
      link: outcome.url === null ? -1 : (draft.index.get(outcome.url) ?? -1),
      kind: outcome.url === null ? 'unknown' : by?.kind === 'navigation' ? 'navigation' : 'click',
      ...(by?.kind === 'navigation' ? { type: by.data.type } : {}),
    };
    this.current = this.draft(view.url, outcome.ts);
    this.open = false;
    if (view.outcome.kind === 'click') this.clicked = { seq: view.seq, url: outcome.url! };
    this.options.onRecord(view);
  }
}

const STEP_CODES = { 'link-press': 'd', 'link-click': 'c', 'link-open': 'o' } as const;

const elementKey = (element: number | undefined, url: string): string => (element === undefined ? url : `#${element}`);

const close = (a: RectTuple, b: RectTuple): boolean => a.every((x, i) => Math.abs(x - b[i]) < 0.15);

/** `crypto.randomUUID` недоступен на страницах без HTTPS. */
function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
}

function sameOriginOf(url: string, pageUrl: string): boolean {
  try {
    return new URL(url).origin === new URL(pageUrl).origin;
  } catch {
    return false;
  }
}

/** Точности в пиксель мало: у порога решения она меняет исход. */
const tenth = (x: number): number => Math.round(x * 10) / 10;

const round3 = (x: number): number => Math.round(x * 1000) / 1000;

/**
 * Обезличивание записи: адреса страниц и ссылок, а также их источники
 * заменяются солёными хешами SHA-256 (16 символов base64url). Совпадение
 * адресов и источников сохраняется — этого достаточно моделям истории
 * и анализу, — а сами адреса без соли восстановить нельзя.
 */
export async function anonymizeView(view: RecordedView, salt: string): Promise<RecordedView> {
  const hash = hasher(salt);
  const originOf = (url: string): string => {
    try {
      return new URL(url).origin;
    } catch {
      return url;
    }
  };
  const [url, origin, trail, links, outcomeUrl] = await Promise.all([
    hash(view.url),
    hash(originOf(view.url)),
    Promise.all(view.trail.map(hash)),
    Promise.all(view.links.map(async (l) => ({ ...l, url: await hash(l.url), origin: await hash(originOf(l.url)) }))),
    view.outcome.url === null ? Promise.resolve(null) : hash(view.outcome.url),
  ]);
  return { ...view, url, origin, trail, links, outcome: { ...view.outcome, url: outcomeUrl } };
}

/**
 * Обезличивание произвольного JSON-значения: каждая строка с адресом заменяется
 * тем же хешем, что в `anonymizeView`. Ключи объектов тоже проверяются: в
 * состоянии марковской модели адреса лежат именно там, по нескольку через «\n».
 */
export async function anonymizeAddresses<T>(value: T, salt: string): Promise<T> {
  const hash = hasher(salt);
  const text = async (s: string): Promise<string> =>
    s.includes('://') ? (await Promise.all(s.split('\n').map((part) => (part.includes('://') ? hash(part) : part)))).join('\n') : s;
  const walk = async (node: unknown): Promise<unknown> => {
    if (typeof node === 'string') return text(node);
    if (Array.isArray(node)) return node.some(needsWalk) ? Promise.all(node.map(walk)) : node;
    if (node === null || typeof node !== 'object') return node;
    return Object.fromEntries(await Promise.all(Object.entries(node).map(async ([k, v]) => [await text(k), needsWalk(v) ? await walk(v) : v])));
  };
  return (await walk(value)) as T;
}

const needsWalk = (x: unknown): boolean => typeof x === 'string' || (typeof x === 'object' && x !== null);

function hasher(salt: string): (value: string) => Promise<string> {
  const cache = new Map<string, Promise<string>>();
  return (value) => {
    let promise = cache.get(value);
    if (!promise) cache.set(value, (promise = digest(`${salt}\n${value}`)));
    return promise;
  };
}

async function digest(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  let binary = '';
  for (const b of bytes.subarray(0, 12)) binary += String.fromCharCode(b);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_');
}
