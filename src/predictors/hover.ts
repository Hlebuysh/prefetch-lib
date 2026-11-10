import type { Prediction, PredictionContext, Predictor } from '../types.ts';

export interface HoverHeuristicOptions {
  id?: string;
  /** Время наведения, после которого ссылка считается вероятной целью, мс. */
  dwellMs?: number;
  /** Оценка вероятности при достаточном наведении. */
  hoverProbability?: number;
  /** Оценка вероятности при нажатии (pointerdown / touchstart). */
  pressProbability?: number;
}

/**
 * Необучаемая эвристика — базовая линия для сравнения с моделями.
 * Воспроизводит правила, принятые в индустрии: наведение дольше порога
 * (режим `moderate` в Chrome — 200 мс, instant.page — 65 мс) и нажатие
 * на ссылке (режим `conservative`).
 */
export class HoverHeuristicPredictor implements Predictor {
  readonly id: string;
  readonly consumes = ['link-hover', 'link-press'] as const;
  readonly horizonMs = 3000;
  private readonly dwellMs: number;
  private readonly hoverProbability: number;
  private readonly pressProbability: number;

  constructor(options: HoverHeuristicOptions = {}) {
    this.id = options.id ?? 'hover';
    this.dwellMs = options.dwellMs ?? 200;
    this.hoverProbability = options.hoverProbability ?? 0.5;
    this.pressProbability = options.pressProbability ?? 0.9;
  }

  predict(ctx: PredictionContext): Prediction[] {
    const press = ctx.telemetry.last('link-press');
    if (press && ctx.now - press.ts < 1000) return [{ url: press.data.url, probability: this.pressProbability }];
    const hover = ctx.telemetry.last('link-hover');
    if (hover?.data.phase === 'enter' && ctx.now - hover.ts >= this.dwellMs) {
      return [{ url: hover.data.url, probability: this.hoverProbability }];
    }
    return [];
  }
}
