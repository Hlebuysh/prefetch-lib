import type { Combiner, CombinerExample, Prediction, ScoredCandidate } from '../types.ts';
import { OnlineLogisticRegression } from '../ml/logistic.ts';
import { logit } from '../ml/math.ts';
import { gather, score } from './static.ts';

export interface StackingOptions {
  /** Идентификаторы моделей в фиксированном порядке — задают размерность мета-модели. */
  predictorIds: readonly string[];
  learningRate?: number;
}

/**
 * Стекинг (Wolpert, 1992): мета-модель — логистическая регрессия над
 * логитами базовых моделей. В отличие от усреднения умеет и усиливать
 * согласованные сигналы, и исправлять систематическую некалиброванность
 * отдельной модели (вес < 1 «остужает» самоуверенную модель).
 *
 * Признаки на каждую модель: logit(pᵢ) и индикатор «модель высказалась».
 * До обучения мета-модель повторяет самую уверенную из высказавшихся
 * моделей (как MaxCombiner), поэтому холодный старт безопасен.
 */
export class StackingCombiner implements Combiner {
  readonly id = 'stacking';
  private readonly ids: readonly string[];
  private readonly meta: OnlineLogisticRegression;

  constructor(options: StackingOptions) {
    this.ids = options.predictorIds;
    this.meta = new OnlineLogisticRegression(this.ids.length * 2 + 1, {
      // Начальное приближение: итог = максимальный логит (последний признак).
      weights: [...new Array<number>(this.ids.length * 2).fill(0), 1],
      learningRate: options.learningRate ?? 0.05,
      l2: 1e-3,
    });
  }

  private features(contributions: Record<string, number>): number[] {
    const x: number[] = [];
    let best = -Infinity;
    for (const id of this.ids) {
      const p = contributions[id];
      if (p === undefined) {
        x.push(0, 0);
      } else {
        const z = logit(p) / 4; // масштаб ~[-3.5, 3.5]
        x.push(z, 1);
        best = Math.max(best, z * 4);
      }
    }
    x.push(Number.isFinite(best) ? best : 0);
    return x;
  }

  combine(perPredictor: ReadonlyMap<string, readonly Prediction[]>): ScoredCandidate[] {
    return score(gather(perPredictor), (c) => this.meta.predict(this.features(c)));
  }

  learn(examples: CombinerExample[]): void {
    for (const e of examples) {
      if (!Object.keys(e.contributions).length) continue;
      this.meta.update(this.features(e.contributions), e.label, Math.min(e.weight, 4));
    }
  }

  exportState(): unknown {
    return { ids: this.ids, meta: this.meta.exportState() };
  }

  importState(state: unknown): void {
    const s = state as { ids?: string[]; meta?: unknown } | undefined;
    // Веса мета-модели привязаны к составу и порядку базовых моделей.
    if (!s || !Array.isArray(s.ids) || s.ids.join('|') !== this.ids.join('|')) return;
    this.meta.importState(s.meta);
  }

  reset(): void {
    this.meta.reset();
  }
}
