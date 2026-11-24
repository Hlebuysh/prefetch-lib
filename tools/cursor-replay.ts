// Воспроизведение записанных траекторий курсора через движок WebPrefetch.
//
// Журнал превращается в последовательность событий телеметрии — тех же, что
// порождают сенсоры библиотеки в браузере (pointer, link-hover, link-press,
// link-click), — и подаётся в PrefetchEngine с управляемыми часами. Движок
// работает как на странице: такты предсказания, политика, разметка исходов и
// дообучение моделей. Снаружи наблюдаются только отчёты тактов, по которым
// считаются метрики. Модуль не читает диск — это делает replay-cursor.ts.
//
// Координаты: журналы содержат положение курсора в системе документа (pageX/Y),
// и прямоугольники ссылок восстановлены в той же системе. Признаки модели
// курсора инвариантны к сдвигу, поэтому общая система координат вместо системы
// вьюпорта на них не влияет.

import { MaxCombiner, ModelRegistry, PrefetchEngine, RecordingExecutor, seededRandom, summarize, UtilityPolicy } from '../src/index.ts';
import type { Clock, Combiner, LinkCandidate, MetricsSummary, Policy, Predictor, RoundReport } from '../src/index.ts';
import { resolveHref, type CursorEvent, type SerpGeometry, type SerpLayout } from './cursor-data.ts';

// ───────────────────────────── Трасса ─────────────────────────────

export type ReplayStep =
  | { ts: number; kind: 'pointer'; x: number; y: number }
  | { ts: number; kind: 'link-hover'; url: string; phase: 'enter' | 'leave' }
  | { ts: number; kind: 'link-press'; url: string }
  | { ts: number; kind: 'link-click'; url: string };

/** Один просмотр страницы, готовый к воспроизведению. */
export interface Trace {
  id: string;
  pageUrl: string;
  start: number;
  end: number;
  steps: ReplayStep[];
  candidates: LinkCandidate[];
  /** Адрес ссылки, по которой кликнули (просмотр закончился переходом), или `null`. */
  clicked: string | null;
}

/** События с положением курсора, из которых строится телеметрия. */
const POSITIONED = new Set(['mousemove', 'mouseover', 'mousedown', 'mouseup', 'click']);

/**
 * Строит трассу из журнала: адрес ссылки под курсором берётся по XPath элемента,
 * который записал браузер участника (это точнее восстановленной вёрстки), а
 * прямоугольники кандидатов — из восстановленной вёрстки. Трасса обрывается на
 * первом клике по ссылке, уводящей со страницы.
 */
export function buildTrace(id: string, events: readonly CursorEvent[], geometry: SerpGeometry, layout: SerpLayout, pageUrl: string): Trace {
  const anchorUrls = geometry.anchors.map((a) => resolveHref(a.href, a.target));
  const xpathIndex = new Map(geometry.xpaths.map((x, i) => [x, i]));
  const urlAt = (xpath: string): string | null => {
    const i = xpathIndex.get(xpath);
    const anchor = i === undefined ? null : geometry.xpathAnchor[i];
    return anchor === null || anchor < 0 ? null : anchorUrls[anchor];
  };

  const pageOrigin = new URL(pageUrl).origin;
  const candidates: LinkCandidate[] = [];
  anchorUrls.forEach((url, i) => {
    const box = layout.anchorBoxes[i];
    if (!url || !box || url === pageUrl) return;
    candidates.push({ url, rect: { x: box[0], y: box[1], width: box[2], height: box[3] }, inViewport: true, sameOrigin: new URL(url).origin === pageOrigin });
  });

  const steps: ReplayStep[] = [];
  let hovered: string | null = null;
  let clicked: string | null = null;
  const start = events.length ? events[0].ts : 0;
  let end = start;
  for (const e of events) {
    end = e.ts;
    if (!POSITIONED.has(e.type)) continue;
    steps.push({ ts: e.ts, kind: 'pointer', x: e.x, y: e.y });
    const url = urlAt(e.xpath);
    if (url !== hovered) {
      if (hovered) steps.push({ ts: e.ts, kind: 'link-hover', url: hovered, phase: 'leave' });
      if (url) steps.push({ ts: e.ts, kind: 'link-hover', url, phase: 'enter' });
      hovered = url;
    }
    if (url && e.type === 'mousedown') steps.push({ ts: e.ts, kind: 'link-press', url });
    if (url && e.type === 'click') {
      steps.push({ ts: e.ts, kind: 'link-click', url });
      clicked = url;
      break;
    }
  }
  // Документ закрывается (или выгружается после клика) — курсор покидает ссылку.
  // Иначе наведение из этого просмотра «перетекло» бы в следующий.
  if (hovered) steps.push({ ts: end, kind: 'link-hover', url: hovered, phase: 'leave' });
  return { id, pageUrl, start, end, steps, candidates, clicked };
}

// ───────────────────────────── Часы ─────────────────────────────

/** Часы воспроизведения: время идёт только через `advanceTo`, таймеры срабатывают по порядку. */
export class ReplayClock implements Clock {
  private t = 0;
  private timers: { at: number; seq: number; fn: () => void }[] = [];
  private seq = 0;

  now(): number {
    return this.t;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const timer = { at: this.t + Math.max(0, ms), seq: this.seq++, fn };
    this.timers.push(timer);
    return timer;
  }

  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer !== handle);
  }

  advanceTo(target: number): void {
    for (;;) {
      let due: (typeof this.timers)[number] | undefined;
      for (const timer of this.timers) if (timer.at <= target && (!due || timer.at < due.at || (timer.at === due.at && timer.seq < due.seq))) due = timer;
      if (!due) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.t = Math.max(this.t, due.at);
      due.fn();
    }
    this.t = Math.max(this.t, target);
  }
}

// ───────────────────────────── Воспроизведение ─────────────────────────────

export interface ReplayOptions {
  predictors: Predictor[];
  combiner?: Combiner;
  policy?: Policy;
  /** Дообучать модели по исходам просмотров (по умолчанию да). */
  learn?: boolean;
  /** Пороги вероятности, для которых считаются метрики «загрузить заранее». */
  thresholds?: readonly number[];
  /** Пауза между просмотрами на часах воспроизведения, мс. */
  gapMs?: number;
  seed?: number;
}

/** Исход одного просмотра для одного порога. */
export interface ThresholdOutcome {
  /** Сколько различных адресов достигли порога до клика (или до конца просмотра). */
  fetched: number;
  /** Опережение клика для цели, мс; `null` — цель порога не достигла. */
  leadMs: number | null;
}

/** Что сделала политика движка в одном просмотре. */
export interface PolicyOutcome {
  /** Различных адресов, загруженных заранее (prefetch или prerender). */
  prefetched: number;
  /** Из них — не цель клика. */
  prefetchWasted: number;
  /** Различных адресов, к источникам которых открыто соединение (preconnect). */
  preconnected: number;
  /** Из них — к источнику, отличному от источника цели. */
  preconnectWasted: number;
  /** Опережение загрузки цели, мс; `null` — цель заранее не загружалась. */
  prefetchLeadMs: number | null;
  /** Опережение прогрева соединения с источником цели (любым действием), мс; `null` — не прогревалось. */
  warmLeadMs: number | null;
  /** Цель на том же источнике, что и страница: соединение и так открыто. */
  targetSameOrigin: boolean;
}

export interface TraceResult {
  id: string;
  clicked: string | null;
  /** По порогам из `thresholds`. */
  outcomes: ThresholdOutcome[];
  policy: PolicyOutcome;
  /** Сколько мс до клика цель непрерывно была лучшим кандидатом ансамбля; `null` — не была в последнем такте. */
  top1LeadMs: number | null;
  /** Была ли цель лучшим кандидатом в последнем такте перед кликом. */
  top1AtClick: boolean;
}

export interface ReplayResult {
  traces: TraceResult[];
  thresholds: readonly number[];
  /** Метрики самого движка: решения политики и качество моделей. */
  engine: MetricsSummary;
}

export const DEFAULT_THRESHOLDS = [0.1, 0.2, 0.3, 0.5, 0.7, 0.9] as const;

/** Частая сетка порогов 0,05…0,95 — для кривых «полнота — лишние загрузки». */
export const FINE_THRESHOLDS: readonly number[] = Array.from({ length: 19 }, (_, i) => (i + 1) * 5 / 100);

/**
 * Прогоняет трассы через один экземпляр движка — как одна долгоживущая вкладка,
 * в которой модели дообучаются от просмотра к просмотру (предварительно-
 * последовательная оценка: каждый просмотр сначала служит тестом, затем обучением).
 */
export async function replay(traces: readonly Trace[], options: ReplayOptions): Promise<ReplayResult> {
  const thresholds = options.thresholds ?? DEFAULT_THRESHOLDS;
  const gapMs = options.gapMs ?? 10_000;
  const clock = new ReplayClock();
  let current: Trace | null = null;
  const registry = new ModelRegistry({ predictors: options.predictors, combiner: options.combiner ?? new MaxCombiner() });
  const engine = new PrefetchEngine({
    registry,
    // Ссылки выдачи ведут на другие сайты; в сценарии «сайт с библиотекой» они были бы своими.
    policy: options.policy ?? new UtilityPolicy({ sameOriginOnly: false }),
    executor: new RecordingExecutor(),
    candidates: { collect: () => current?.candidates ?? [] },
    clock,
    random: seededRandom(options.seed ?? 1),
    learnLocally: options.learn ?? true,
    dryRun: true,
  });
  await engine.start();

  // Отчёты тактов текущего просмотра.
  let rounds: RoundReport[] = [];
  engine.on('round', (report) => {
    if (current) rounds.push(report);
  });

  const results: TraceResult[] = [];
  for (const trace of traces) {
    const base = clock.now() + gapMs;
    const at = (ts: number) => base + (ts - trace.start);
    clock.advanceTo(base);
    current = trace;
    rounds = [];
    engine.emit('navigation', { url: trace.pageUrl, type: 'load', trail: [] }, base);
    let clickTs: number | null = null;
    for (const step of trace.steps) {
      const ts = at(step.ts);
      clock.advanceTo(ts);
      switch (step.kind) {
        case 'pointer':
          engine.emit('pointer', { x: step.x, y: step.y }, ts);
          break;
        case 'link-hover':
          engine.emit('link-hover', { url: step.url, phase: step.phase }, ts);
          break;
        case 'link-press':
          engine.emit('link-press', { url: step.url }, ts);
          break;
        case 'link-click':
          clickTs = ts;
          engine.emit('link-click', { url: step.url }, ts);
          break;
      }
    }
    if (clickTs === null) {
      clock.advanceTo(at(trace.end));
    } else {
      // Как в браузере: после клика документ выгружается, а новая страница начинает
      // собственный просмотр. Без этого таймер «переоткрыть просмотр» (для SPA)
      // сработал бы в паузе между трассами и исказил метрики следующей.
      engine.emit('navigation', { url: trace.clicked!, type: 'load', trail: [trace.pageUrl] }, clickTs);
    }
    engine.emit('lifecycle', { phase: 'pagehide' }, clock.now());
    const endTs = clickTs ?? clock.now();
    results.push(evaluateTrace(trace, rounds.filter((r) => r.ts < endTs), endTs, thresholds));
    current = null;
  }
  engine.stop();
  return { traces: results, thresholds, engine: summarize(engine.metrics.snapshot()) };
}

/** Метрики просмотра по тактам, предшествовавшим клику (или концу просмотра). */
export function evaluateTrace(
  trace: Pick<Trace, 'id' | 'clicked'> & { pageUrl?: string },
  rounds: readonly RoundReport[],
  endTs: number,
  thresholds: readonly number[],
): TraceResult {
  const firstCross = thresholds.map(() => new Map<string, number>());
  for (const round of rounds) {
    for (const s of round.scored) {
      thresholds.forEach((t, k) => {
        if (s.probability >= t && !firstCross[k].has(s.url)) firstCross[k].set(s.url, round.ts);
      });
    }
  }
  const outcomes = firstCross.map((crossed): ThresholdOutcome => {
    const ts = trace.clicked ? crossed.get(trace.clicked) : undefined;
    return { fetched: crossed.size, leadMs: ts === undefined ? null : endTs - ts };
  });

  let top1LeadMs: number | null = null;
  let top1AtClick = false;
  if (trace.clicked) {
    let streakStart: number | null = null;
    for (const round of rounds) {
      const best = round.scored[0]; // ансамбль сортирует по убыванию
      if (best && best.url === trace.clicked) streakStart ??= round.ts;
      else streakStart = null;
    }
    top1AtClick = streakStart !== null;
    top1LeadMs = streakStart === null ? null : endTs - streakStart;
  }
  return { id: trace.id, clicked: trace.clicked, outcomes, policy: policyOutcome(trace, rounds, endTs), top1LeadMs, top1AtClick };
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/** Разбор решений политики: что загружено, какие соединения открыты и когда. */
function policyOutcome(trace: Pick<Trace, 'clicked'> & { pageUrl?: string }, rounds: readonly RoundReport[], endTs: number): PolicyOutcome {
  const prefetch = new Map<string, number>();
  const preconnect = new Map<string, number>();
  let warmTs: number | null = null;
  const targetOrigin = trace.clicked ? originOf(trace.clicked) : null;
  for (const round of rounds) {
    for (const d of round.decisions) {
      const first = d.action === 'preconnect' ? preconnect : prefetch;
      if (!first.has(d.url)) first.set(d.url, round.ts);
      if (targetOrigin !== null && warmTs === null && originOf(d.url) === targetOrigin) warmTs = round.ts;
    }
  }
  const prefetchTs = trace.clicked ? prefetch.get(trace.clicked) : undefined;
  return {
    prefetched: prefetch.size,
    prefetchWasted: prefetch.size - (prefetchTs === undefined ? 0 : 1),
    preconnected: preconnect.size,
    preconnectWasted: [...preconnect.keys()].filter((url) => originOf(url) !== targetOrigin).length,
    prefetchLeadMs: prefetchTs === undefined ? null : endTs - prefetchTs,
    warmLeadMs: warmTs === null ? null : endTs - warmTs,
    targetSameOrigin: targetOrigin !== null && trace.pageUrl !== undefined && targetOrigin === originOf(trace.pageUrl),
  };
}

// ───────────────────────────── Сводка ─────────────────────────────

export interface ThresholdSummary {
  threshold: number;
  /** Просмотров с кликом по ссылке. */
  clicks: number;
  /** Доля кликов, цель которых достигла порога до клика. */
  recall: number;
  /** То же, но не позже чем за `minLeadMs` до клика — успели бы загрузить. */
  recallUseful: number;
  medianLeadMs: number | null;
  /** Доля «загрузок», которые пригодились. */
  precision: number;
  /** Загрузок впустую на просмотр. */
  wastePerView: number;
}

export function summarizeThresholds(results: readonly TraceResult[], thresholds: readonly number[], minLeadMs = 300): ThresholdSummary[] {
  const clicks = results.filter((r) => r.clicked).length;
  return thresholds.map((threshold, k) => {
    let hits = 0;
    let useful = 0;
    let fetched = 0;
    const leads: number[] = [];
    for (const r of results) {
      const o = r.outcomes[k];
      fetched += o.fetched;
      if (o.leadMs !== null) {
        hits += 1;
        leads.push(o.leadMs);
        if (o.leadMs >= minLeadMs) useful += 1;
      }
    }
    return {
      threshold,
      clicks,
      recall: ratio(hits, clicks),
      recallUseful: ratio(useful, clicks),
      medianLeadMs: median(leads),
      precision: ratio(hits, fetched),
      wastePerView: ratio(fetched - hits, results.length),
    };
  });
}

/**
 * Лучшая полнота, достижимая при среднем числе лишних загрузок не больше `budget`:
 * верхняя огибающая точек «лишние загрузки → полнота» по порогам с линейной
 * интерполяцией между соседними порогами (смешивание двух порогов в нужной пропорции).
 */
export function recallAtWaste(points: readonly { waste: number; recall: number }[], budget: number): number {
  const sorted = [{ waste: 0, recall: 0 }, ...points].sort((a, b) => a.waste - b.waste || a.recall - b.recall);
  const hull: { waste: number; recall: number }[] = [];
  for (const p of sorted) {
    if (hull.length && p.recall <= hull[hull.length - 1].recall) continue; // доминируемая точка
    hull.push(p);
  }
  let best = 0;
  for (let i = 0; i < hull.length; i++) {
    const p = hull[i];
    if (p.waste <= budget) {
      best = p.recall;
      continue;
    }
    const q = hull[i - 1];
    best = q.recall + ((p.recall - q.recall) * (budget - q.waste)) / (p.waste - q.waste);
    break;
  }
  return best;
}

export interface PolicyEconomics {
  /** Минимальное опережение, при котором загрузка документа успевает завершиться, мс. */
  minLeadMs: number;
  /** Выигрыш и стоимость действий — как в UtilityPolicy по умолчанию. */
  prefetchMs: number;
  prefetchKb: number;
  preconnectMs: number;
  preconnectKb: number;
}

export const DEFAULT_ECONOMICS: PolicyEconomics = { minLeadMs: 300, prefetchMs: 400, prefetchKb: 35, preconnectMs: 100, preconnectKb: 2 };

export interface PolicySummary {
  clicks: number;
  prefetchPerView: number;
  /** Доля загрузок, которые пригодились. */
  prefetchPrecision: number;
  /** Доля кликов, цель которых загружена не позже чем за `minLeadMs`. */
  prefetchRecallUseful: number;
  preconnectPerView: number;
  /** Доля кликов по ссылкам на чужой источник, соединение с которым прогрето заранее (≥ `preconnectMs`). */
  warmRecall: number;
  /** Трафик впустую на просмотр, КБ. */
  wasteKbPerView: number;
  /**
   * Оценка сэкономленного ожидания на клик, мс: опережение, но не больше
   * выигрыша действия (загрузка не может сэкономить больше, чем длится сама).
   */
  savedMsPerClick: number;
}

export function summarizePolicy(results: readonly TraceResult[], economics: PolicyEconomics = DEFAULT_ECONOMICS): PolicySummary {
  const e = economics;
  let clicks = 0;
  let crossOriginClicks = 0;
  let prefetched = 0;
  let prefetchHits = 0;
  let useful = 0;
  let preconnected = 0;
  let warm = 0;
  let wasteKb = 0;
  let saved = 0;
  for (const r of results) {
    const p = r.policy;
    prefetched += p.prefetched;
    preconnected += p.preconnected;
    wasteKb += p.prefetchWasted * e.prefetchKb + p.preconnectWasted * e.preconnectKb;
    if (!r.clicked) continue;
    clicks += 1;
    if (p.prefetchLeadMs !== null) {
      prefetchHits += 1;
      if (p.prefetchLeadMs >= e.minLeadMs) useful += 1;
    }
    if (!p.targetSameOrigin) {
      crossOriginClicks += 1;
      if (p.warmLeadMs !== null && p.warmLeadMs >= e.preconnectMs) warm += 1;
    }
    const fromPrefetch = p.prefetchLeadMs === null ? 0 : Math.min(p.prefetchLeadMs, e.prefetchMs);
    const fromWarm = p.warmLeadMs === null || p.targetSameOrigin ? 0 : Math.min(p.warmLeadMs, e.preconnectMs);
    saved += Math.max(fromPrefetch, fromWarm);
  }
  return {
    clicks,
    prefetchPerView: ratio(prefetched, results.length),
    prefetchPrecision: ratio(prefetchHits, prefetched),
    prefetchRecallUseful: ratio(useful, clicks),
    preconnectPerView: ratio(preconnected, results.length),
    warmRecall: ratio(warm, crossOriginClicks),
    wasteKbPerView: ratio(wasteKb, results.length),
    savedMsPerClick: ratio(saved, clicks),
  };
}

export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const ratio = (a: number, b: number): number => (b > 0 ? a / b : 0);

