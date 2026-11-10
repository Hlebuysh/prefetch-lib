import type { LinkCandidate, PredictionContext } from '../types.ts';
import { clamp } from '../ml/math.ts';
import type { LogisticOptions } from '../ml/logistic.ts';
import { FeaturePredictor, type FeatureExtractor } from './feature.ts';

interface GeometryShared {
  viewArea: number;
  maxArea: number;
  halfDiagonal: number;
}

/**
 * Признаки «статической привлекательности» ссылки: размер, положение,
 * видимость и время на странице. Не требуют ни одного события ввода,
 * поэтому работают и на сенсорных устройствах. Набор близок к метрикам
 * якорей, которые собирает Navigation Predictor в Chromium.
 */
export const linkGeometryExtractor: FeatureExtractor<GeometryShared> = {
  names: ['area', 'relativeArea', 'centrality', 'topness', 'inViewport', 'sameOrigin', 'dwell'],

  prepare(ctx: PredictionContext): GeometryShared | null {
    const { width, height } = ctx.viewport;
    if (width <= 0 || height <= 0) return null;
    let maxArea = 0;
    for (const c of ctx.candidates) if (c.rect) maxArea = Math.max(maxArea, c.rect.width * c.rect.height);
    if (maxArea <= 0) return null;
    return { viewArea: width * height, maxArea, halfDiagonal: Math.hypot(width, height) / 2 };
  },

  extract(c: LinkCandidate, ctx: PredictionContext, s: GeometryShared): number[] | null {
    if (!c.rect) return null;
    const { width, height } = ctx.viewport;
    const area = c.rect.width * c.rect.height;
    const cx = c.rect.x + c.rect.width / 2;
    const cy = c.rect.y + c.rect.height / 2;
    return [
      // Корень сглаживает разброс: ссылка в 11 % экрана уже даёт 1.
      clamp(Math.sqrt(area / s.viewArea) * 3, 0, 1),
      area / s.maxArea,
      1 - clamp(Math.hypot(cx - width / 2, cy - height / 2) / s.halfDiagonal, 0, 1),
      1 - clamp(cy / height, 0, 1),
      c.inViewport ? 1 : 0,
      c.sameOrigin ? 1 : 0,
      // Логарифм времени на странице, насыщается на одной минуте.
      clamp(Math.log1p(ctx.dwellMs / 1000) / Math.log1p(60), 0, 1),
    ];
  },
};

/**
 * Априорные веса: рядовая ссылка получает p ≈ 0.02, самая крупная в центре
 * экрана — до ≈ 0.2. До обучения модель осторожна и сама по себе не вызывает
 * загрузку; её задача — ранжирование и вклад в ансамбль.
 */
const GEOMETRY_PRIOR: LogisticOptions = {
  weights: [1.0, 1.0, 0.8, 0.3, 1.0, 0.4, 0.0],
  bias: -6,
  learningRate: 0.05,
};

export function createLinkGeometryPredictor(options: { id?: string; logistic?: LogisticOptions } = {}): FeaturePredictor<GeometryShared> {
  return new FeaturePredictor({
    id: options.id ?? 'geometry',
    extractor: linkGeometryExtractor,
    logistic: { ...GEOMETRY_PRIOR, ...options.logistic },
  });
}
