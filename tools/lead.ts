// Запас времени предзагрузки: сколько проходит от решения до нажатия и до перехода.

import type { StoredTrace } from '../extension/src/traces.ts';
import { withoutVerdict } from './own-traces.ts';
import { addressBook, type ReplayedDecision } from './view-replay.ts';

export const MARGINS_MS = [200, 400, 1000] as const;
export const QUANTILES = [0.1, 0.25, 0.5, 0.75, 0.9] as const;

export interface LeadHit {
  /** До клика по ссылке либо смены адреса в SPA. */
  toOutcome: number;
  /** До нажатия на выбранную ссылку; отрицательно, если решение принято после него. `null` — нажатия не было. */
  toPress: number | null;
  /** Переход загрузил новый документ; `null` — неизвестно. */
  document: boolean | null;
}

export interface LeadSample {
  views: number;
  /** Просмотры без вердикта: исход неизвестен либо ждали уже нажатую ссылку. В остальные числа не входят. */
  excluded: number;
  /** Просмотры v1 без перехода: отказ от потери наблюдения там не отличить, и они входят в промахи. */
  ambiguous: number;
  navigations: number;
  /** Из переходов — клики, после которых смена страницы не подтверждена (например, открылось окно на странице). */
  unconfirmed: number;
  prefetches: number;
  hits: LeadHit[];
}

export interface LeadDistribution {
  n: number;
  /** По `QUANTILES`, мс; `null` при n = 0. */
  quantiles: number[] | null;
  margins: { ms: number; count: number; ofHits: number; ofNavigations: number }[];
}

/** Решения, записанные в браузере, в адресах `addressBook`. */
export function recordedDecisions(views: readonly StoredTrace[]): ReplayedDecision[][] {
  const address = addressBook(views);
  return views.map((v) => v.decisions.map(([t, link, action, probability]) => ({ t, url: address(v.links[link].url), action, probability })));
}

/**
 * Просмотры документов, где курсор побывал хотя бы в `minPoints` разных точках.
 * Автоматизация браузера ходит по страницам без мыши или ставит курсор сразу в цель.
 * Считается по документу: отдельные просмотры внутри SPA бывают слишком короткими.
 */
export function withPointer(views: readonly StoredTrace[], minPoints: number): Set<StoredTrace> {
  const points = new Map<unknown, Set<string>>();
  const key = (v: StoredTrace): unknown => v.doc ?? v;
  for (const v of views) {
    const seen = points.get(key(v)) ?? new Set<string>();
    points.set(key(v), seen);
    for (const s of v.steps) if (s[0] === 'p') seen.add(`${s[2]},${s[3]}`);
  }
  return new Set(views.filter((v) => points.get(key(v))!.size >= minPoints));
}

/** `included` ограничивает подсчёт частью просмотров; без него берутся все. */
export function collectLeads(views: readonly StoredTrace[], decisions: readonly (readonly ReplayedDecision[])[], included?: ReadonlySet<StoredTrace>): LeadSample {
  const address = addressBook(views);
  const skipped = withoutVerdict(views);
  // Переоткрытый просмотр без вердикта с известным уходом означает, что клик всё-таки сработал, только медленно.
  const awaited = new Set([...skipped].filter((v) => v.exit && v.cause === 'reopen').map((v) => `${v.doc}:${v.seq! - 1}`));
  const sample: LeadSample = { views: 0, excluded: [...skipped].filter((v) => !included || included.has(v)).length, ambiguous: 0, navigations: 0, unconfirmed: 0, prefetches: 0, hits: [] };
  views.forEach((view, i) => {
    if (skipped.has(view) || (included && !included.has(view))) return;
    const { outcome } = view;
    sample.views += 1;
    const target = outcome.url === null ? null : address(outcome.url);
    if (target !== null) sample.navigations += 1;
    else if (view.v === 1) sample.ambiguous += 1;
    if (view.result === 'stayed' && !awaited.has(`${view.doc}:${view.seq}`)) sample.unconfirmed += 1;
    const press = view.steps.findLast((s) => s[0] === 'd' && s[2] === outcome.link && s[1] <= outcome.t);
    for (const d of decisions[i]) {
      if (d.action !== 'prefetch' && d.action !== 'prerender') continue;
      sample.prefetches += 1;
      if (d.url !== target) continue;
      sample.hits.push({ toOutcome: outcome.t - d.t, toPress: press ? press[1] - d.t : null, document: loadsDocument(view) });
    }
  });
  return sample;
}

function loadsDocument(view: StoredTrace): boolean | null {
  if (view.load || view.exit) return true;
  if (view.v === 1) return null; // отчёт о загрузке мог потеряться
  return view.outcome.kind === 'navigation' || view.result === 'spa' || view.result === 'spa-other' ? false : null;
}

/** Квантиль с линейной интерполяцией между соседними наблюдениями. */
export function quantile(sorted: readonly number[], p: number): number {
  const at = (sorted.length - 1) * p;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return sorted[low] + (sorted[high] - sorted[low]) * (at - low);
}

export function distribution(leads: readonly number[], navigations: number): LeadDistribution {
  const sorted = [...leads].sort((a, b) => a - b);
  const ratio = (a: number, b: number): number => (b ? a / b : 0);
  return {
    n: sorted.length,
    quantiles: sorted.length ? QUANTILES.map((p) => quantile(sorted, p)) : null,
    margins: MARGINS_MS.map((ms) => {
      const count = sorted.filter((x) => x >= ms).length;
      return { ms, count, ofHits: ratio(count, sorted.length), ofNavigations: ratio(count, navigations) };
    }),
  };
}

export function summarizeLeads(sample: LeadSample) {
  const { hits, navigations, prefetches, views, excluded, ambiguous, unconfirmed } = sample;
  const outcome = (group: LeadHit[]) => distribution(group.map((h) => h.toOutcome), navigations);
  return {
    views,
    excluded,
    ambiguous,
    navigations,
    unconfirmed,
    prefetches,
    hits: hits.length,
    precision: prefetches ? hits.length / prefetches : 0,
    recall: navigations ? hits.length / navigations : 0,
    withoutPress: hits.filter((h) => h.toPress === null).length,
    afterPress: hits.filter((h) => h.toPress !== null && h.toPress <= 0).length,
    toPress: distribution(hits.flatMap((h) => (h.toPress === null ? [] : [h.toPress])), navigations),
    toOutcome: outcome(hits),
    toOutcomePressed: outcome(hits.filter((h) => h.toPress !== null)),
    toOutcomeDocument: outcome(hits.filter((h) => h.document === true)),
    toOutcomeSpa: outcome(hits.filter((h) => h.document === false)),
    toOutcomeUnknown: outcome(hits.filter((h) => h.document === null)),
  };
}

/** Доля просмотров, начавшихся до конца какого-либо более раннего: в v1 стенд учит модели на нём раньше времени. */
export function overlapping(views: readonly StoredTrace[]): number {
  let end = -Infinity;
  let count = 0;
  for (const v of [...views].sort((a, b) => a.start - b.start)) {
    if (v.start < end) count += 1;
    end = Math.max(end, v.start + v.outcome.t);
  }
  return views.length ? count / views.length : 0;
}

/** Насколько воспроизведение повторило поле: решения с тем же адресом и действием в том же просмотре. */
export function agreement(field: readonly (readonly ReplayedDecision[])[], replayed: readonly (readonly ReplayedDecision[])[]) {
  let recorded = 0;
  let sameTarget = 0;
  let sameMoment = 0;
  let repeated = 0;
  field.forEach((decisions, i) => {
    recorded += decisions.length;
    repeated += replayed[i].length;
    for (const d of decisions) {
      const match = replayed[i].find((r) => r.url === d.url && r.action === d.action);
      if (match) sameTarget += 1;
      if (match?.t === d.t) sameMoment += 1;
    }
  });
  return { recorded, repeated, sameTarget, sameMoment };
}
