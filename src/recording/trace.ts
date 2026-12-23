import type { CandidateSource, Environment, Feedback, LinkCandidate, SpeculationAction, TelemetryEvent, TelemetryKind } from '../types.ts';
import type { EngineEvents } from '../core/engine.ts';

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

/** Шаг записи. Время — мс от начала просмотра, координаты — в системе документа. */
export type RecordedStep =
  | ['p', t: number, x: number, y: number] // курсор
  | ['s', t: number, y: number] // прокрутка
  | ['h', t: number, link: number, enter: 0 | 1] // наведение на ссылку / уход с неё
  | ['d', t: number, link: number] // нажатие на ссылке
  | ['c', t: number, link: number]; // клик по ссылке

export interface RecordedLink {
  url: string;
  /** Хеш источника ссылки; заполняется при обезличивании. */
  origin?: string;
  sameOrigin: boolean;
  /** Прямоугольник в координатах документа при первом измерении; `null` — не измерялась. */
  rect: [x: number, y: number, width: number, height: number] | null;
}

export interface RecordedView {
  v: 1;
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
  /** Решения политики: время, ссылка, действие, вероятность. */
  decisions: [t: number, link: number, action: SpeculationAction, probability: number][];
  /** Исход: переход по ссылке страницы (`link` ≥ 0), иной переход (`link` = −1) или закрытие (`url` = null). */
  outcome: { t: number; url: string | null; link: number };
  /** Запись обрезана по `maxSteps`. */
  truncated?: boolean;
}

export interface TraceRecorderOptions {
  /** Куда отдавать завершённый просмотр. */
  onRecord: (view: RecordedView) => void;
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
export const RECORDED_TELEMETRY: readonly TelemetryKind[] = ['pointer', 'scroll', 'link-hover', 'link-press', 'link-click'];

interface Draft {
  view: RecordedView;
  index: Map<string, number>;
}

export class TraceRecorder {
  private readonly options: TraceRecorderOptions;
  private readonly maxSteps: number;
  private readonly maxLinks: number;
  private current: Draft | null = null;
  /** Просмотр, завершённый SPA-переходом: его исход приходит после события навигации. */
  private previous: Draft | null = null;
  private scrollY = 0;

  constructor(options: TraceRecorderOptions) {
    this.options = options;
    this.maxSteps = options.maxSteps ?? 20_000;
    this.maxLinks = options.maxLinks ?? 2_000;
  }

  /** Подключиться к событиям движка; возвращает функцию отключения. */
  attach(engine: { on<K extends keyof EngineEvents>(type: K, listener: (payload: EngineEvents[K]) => void): () => void }): () => void {
    const off = [
      engine.on('telemetry', (event) => this.onTelemetry(event)),
      engine.on('round', (report) => {
        const draft = this.current;
        if (!draft || !report.decisions.length) return;
        for (const d of report.decisions) {
          const link = this.link(draft, d.url);
          if (link >= 0) draft.view.decisions.push([report.ts - draft.view.start, link, d.action, round3(d.probability)]);
        }
      }),
      engine.on('feedback', (feedback) => this.onFeedback(feedback)),
    ];
    return () => off.forEach((fn) => fn());
  }

  /** Обёртка над источником кандидатов: запоминает геометрию измеренных ссылок. */
  wrap(source: CandidateSource): CandidateSource {
    return {
      start: () => source.start?.(),
      stop: () => source.stop?.(),
      collect: (): LinkCandidate[] => {
        const candidates = source.collect();
        const draft = this.current;
        if (draft) {
          const [sx, sy] = this.offset();
          for (const c of candidates) {
            if (!c.rect) continue;
            const link = this.link(draft, c.url, c.sameOrigin);
            if (link < 0 || draft.view.links[link].rect) continue;
            draft.view.links[link].rect = [Math.round(c.rect.x + sx), Math.round(c.rect.y + sy), Math.round(c.rect.width), Math.round(c.rect.height)];
          }
        }
        return candidates;
      },
    };
  }

  private offset(): [number, number] {
    return this.options.scroll?.() ?? [0, this.scrollY];
  }

  private begin(url: string, trail: readonly string[], ts: number): void {
    const viewport = this.options.viewport?.() ?? { width: 0, height: 0 };
    this.current = {
      view: {
        v: 1,
        url,
        trail: [...trail],
        start: ts,
        viewport: [viewport.width, viewport.height],
        env: this.options.environment?.(),
        links: [],
        steps: [],
        decisions: [],
        outcome: { t: 0, url: null, link: -1 },
      },
      index: new Map(),
    };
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

  private push(draft: Draft, step: RecordedStep): void {
    if (draft.view.steps.length >= this.maxSteps) {
      draft.view.truncated = true;
      return;
    }
    draft.view.steps.push(step);
  }

  private onTelemetry(event: TelemetryEvent): void {
    if (event.kind === 'navigation') {
      const { url, trail } = event.data;
      if (this.current && this.current.view.url !== url) this.previous = this.current;
      this.begin(url, trail, event.ts);
      return;
    }
    if (event.kind === 'scroll') this.scrollY = event.data.y;
    const draft = this.current;
    if (!draft) return;
    const t = event.ts - draft.view.start;
    switch (event.kind) {
      case 'pointer': {
        const [sx, sy] = this.offset();
        this.push(draft, ['p', t, Math.round(event.data.x + sx), Math.round(event.data.y + sy)]);
        break;
      }
      case 'scroll':
        this.push(draft, ['s', t, Math.round(event.data.y)]);
        break;
      case 'link-hover': {
        const link = this.link(draft, event.data.url);
        if (link >= 0) this.push(draft, ['h', t, link, event.data.phase === 'enter' ? 1 : 0]);
        break;
      }
      case 'link-press': {
        const link = this.link(draft, event.data.url);
        if (link >= 0) this.push(draft, ['d', t, link]);
        break;
      }
      case 'link-click': {
        const link = this.link(draft, event.data.url);
        if (link >= 0) this.push(draft, ['c', t, link]);
        break;
      }
    }
  }

  private onFeedback(feedback: Feedback): void {
    const { outcome } = feedback;
    let draft: Draft | null = null;
    if (this.previous?.view.url === outcome.pageUrl) {
      draft = this.previous;
      this.previous = null;
    } else if (this.current?.view.url === outcome.pageUrl) {
      draft = this.current;
      // Движок открывает новый просмотр той же страницы, если после клика документ не выгрузился.
      this.begin(draft.view.url, draft.view.trail, outcome.ts);
    }
    if (!draft) return;
    const view = draft.view;
    view.outcome = { t: Math.max(0, outcome.ts - view.start), url: outcome.url, link: outcome.url === null ? -1 : (draft.index.get(outcome.url) ?? -1) };
    // Просмотр без единого действия и без перехода ничего не добавляет к данным.
    if (!view.steps.length && outcome.url === null) return;
    this.options.onRecord(view);
  }
}

function sameOriginOf(url: string, pageUrl: string): boolean {
  try {
    return new URL(url).origin === new URL(pageUrl).origin;
  } catch {
    return false;
  }
}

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
