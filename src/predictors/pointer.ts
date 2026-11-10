import type { LinkCandidate, PredictionContext, Rect } from '../types.ts';
import { clamp } from '../ml/math.ts';
import type { LogisticOptions } from '../ml/logistic.ts';
import { FeaturePredictor, type FeatureExtractor } from './feature.ts';

interface PointerShared {
  x: number;
  y: number;
  /** Скорость курсора, px/мс. */
  vx: number;
  vy: number;
  speed: number;
  /** Относительное замедление за окно наблюдения, [0, 1]. */
  slowing: number;
  hoverUrl?: string;
  hoverSince: number;
}

/** Окно оценки скорости, мс. */
const VELOCITY_WINDOW_MS = 250;
/** Курсор, неподвижный дольше этого времени, сигнала не несёт. */
const STALE_MS = 3000;
/** Горизонт экстраполяции траектории, мс. */
const LOOKAHEAD_MS = 400;
/** Ссылки дальше этого расстояния и не на пути курсора не оцениваются. */
const SCOPE_PX = 500;

/**
 * Кинематические признаки движения курсора относительно ссылки.
 *
 * Опираются на закономерности целенаправленного движения: к цели курсор
 * летит по почти прямой и перед ней тормозит (Fitts, 1954; Lank et al., 2007),
 * поэтому направление, скорость сближения и замедление позволяют угадать
 * цель за сотни миллисекунд до клика.
 */
export const pointerKinematicsExtractor: FeatureExtractor<PointerShared> = {
  names: ['proximity', 'heading', 'approach', 'onPath', 'inside', 'hoverDwell', 'slowing'],
  consumes: ['pointer', 'link-hover'],

  prepare(ctx: PredictionContext): PointerShared | null {
    const last = ctx.telemetry.last('pointer');
    if (!last || ctx.now - last.ts > STALE_MS) return null;
    const samples = ctx.telemetry.since('pointer', ctx.now - VELOCITY_WINDOW_MS);
    let vx = 0;
    let vy = 0;
    let slowing = 0;
    if (samples.length >= 2) {
      const first = samples[0];
      const dt = Math.max(1, last.ts - first.ts);
      vx = (last.data.x - first.data.x) / dt;
      vy = (last.data.y - first.data.y) / dt;
      if (samples.length >= 4) {
        const mid = samples.length >> 1;
        const early = segmentSpeed(samples[0], samples[mid]);
        const late = segmentSpeed(samples[mid], last);
        if (early > 0.1) slowing = clamp((early - late) / early, 0, 1);
      }
    }
    const hover = ctx.telemetry.last('link-hover');
    return {
      x: last.data.x,
      y: last.data.y,
      vx,
      vy,
      speed: Math.hypot(vx, vy),
      slowing,
      hoverUrl: hover?.data.phase === 'enter' ? hover.data.url : undefined,
      hoverSince: hover?.ts ?? 0,
    };
  },

  extract(c: LinkCandidate, ctx: PredictionContext, s: PointerShared): number[] | null {
    const r = c.rect;
    if (!r) return null;
    const nx = clamp(s.x, r.x, r.x + r.width);
    const ny = clamp(s.y, r.y, r.y + r.height);
    const dist = Math.hypot(nx - s.x, ny - s.y);
    const inside = dist === 0;
    const onPath = inside || (s.speed > 0.05 && rayHits(s, r));
    if (dist > SCOPE_PX && !onPath) return null;

    let heading = 0;
    if (!inside && s.speed > 0.05) {
      const tx = r.x + r.width / 2 - s.x;
      const ty = r.y + r.height / 2 - s.y;
      heading = (tx * s.vx + ty * s.vy) / (Math.hypot(tx, ty) * s.speed || 1);
    }
    const toward = Math.max(0, heading);
    return [
      Math.exp(-dist / 150),
      heading,
      toward * clamp(s.speed / 1.5, 0, 1),
      onPath ? 1 : 0,
      inside ? 1 : 0,
      s.hoverUrl === c.url ? clamp((ctx.now - s.hoverSince) / 300, 0, 1) : 0,
      s.slowing * toward,
    ];
  },
};

function segmentSpeed(a: { ts: number; data: { x: number; y: number } }, b: typeof a): number {
  return Math.hypot(b.data.x - a.data.x, b.data.y - a.data.y) / Math.max(1, b.ts - a.ts);
}

/** Пересекает ли продолженная на LOOKAHEAD_MS траектория прямоугольник (с полями 8 px). */
function rayHits(s: PointerShared, r: Rect): boolean {
  const pad = 8;
  const x0 = r.x - pad;
  const y0 = r.y - pad;
  const x1 = r.x + r.width + pad;
  const y1 = r.y + r.height + pad;
  const dx = s.vx * LOOKAHEAD_MS;
  const dy = s.vy * LOOKAHEAD_MS;
  // Отсечение отрезка прямоугольником (алгоритм Лианга — Барски).
  let t0 = 0;
  let t1 = 1;
  const edges: [number, number][] = [
    [-dx, s.x - x0],
    [dx, x1 - s.x],
    [-dy, s.y - y0],
    [dy, y1 - s.y],
  ];
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return false;
      continue;
    }
    const t = q / p;
    if (p < 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    if (t0 > t1) return false;
  }
  return true;
}

/**
 * Априорные веса: наведение на ссылку в течение ≈150 мс даёт p ≈ 0.4,
 * 300 мс — p ≈ 0.6; движение к ссылке со 100 px — p ≈ 0.15. Это близко к
 * эвристикам Chrome (наведение 200 мс) и instant.page (65 мс), а дальше
 * веса подстраиваются под манеру конкретного пользователя.
 */
const POINTER_PRIOR: LogisticOptions = {
  weights: [1.5, 0.5, 1.0, 1.0, 1.0, 2.0, 0.8],
  bias: -5,
  learningRate: 0.05,
};

/** Модель «клик в ближайшие полторы секунды» по кинематике курсора. */
export function createPointerPredictor(options: { id?: string; horizonMs?: number; logistic?: LogisticOptions } = {}): FeaturePredictor<PointerShared> {
  return new FeaturePredictor({
    id: options.id ?? 'pointer',
    extractor: pointerKinematicsExtractor,
    horizonMs: options.horizonMs ?? 1500,
    logistic: { ...POINTER_PRIOR, ...options.logistic },
    maxCandidates: 24,
  });
}
