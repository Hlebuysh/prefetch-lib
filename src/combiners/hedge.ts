import type { Combiner, CombinerExample, Prediction, ScoredCandidate } from '../types.ts';
import { gather, score } from './static.ts';

export interface HedgeOptions {
  /** Скорость обучения η: чем больше, тем быстрее вес уходит к лучшей модели. */
  learningRate?: number;
  /** Нижняя граница доли веса — модель не «умирает» и может вернуться при смене поведения. */
  minShare?: number;
}

/**
 * Онлайн-ансамбль по алгоритму Hedge (экспоненциальные веса) в постановке
 * «спящих экспертов».
 *
 * Итог — взвешенное среднее оценок тех моделей, которые высказались по
 * данному URL. После исхода вес каждой высказавшейся модели умножается на
 * exp(−η·потеря), где потеря — квадратичная ошибка её оценки. Перенормировка
 * сохраняет суммарный вес высказавшихся, поэтому модель не штрафуется за
 * примеры, в которых она промолчала (например, модель курсора на сенсорном
 * экране). Суммарные потери ансамбля отличаются от потерь лучшей модели
 * на O(√(T·ln N)) — см. Freund & Schapire (1997); Freund et al. (1997).
 */
export class HedgeCombiner implements Combiner {
  readonly id = 'hedge';
  private weights: Record<string, number> = {};
  private readonly eta: number;
  private readonly minShare: number;

  constructor(options: HedgeOptions = {}) {
    this.eta = options.learningRate ?? 2;
    this.minShare = options.minShare ?? 0.02;
  }

  private weight(id: string): number {
    return this.weights[id] ?? 1;
  }

  /** Нормированные веса известных моделей. */
  shares(): Record<string, number> {
    const total = Object.values(this.weights).reduce((a, b) => a + b, 0);
    const out: Record<string, number> = {};
    for (const [id, w] of Object.entries(this.weights)) out[id] = total > 0 ? w / total : 0;
    return out;
  }

  combine(perPredictor: ReadonlyMap<string, readonly Prediction[]>): ScoredCandidate[] {
    return score(gather(perPredictor), (c) => {
      let num = 0;
      let den = 0;
      for (const [id, p] of Object.entries(c)) {
        num += this.weight(id) * p;
        den += this.weight(id);
      }
      return den > 0 ? num / den : 0;
    });
  }

  learn(examples: CombinerExample[]): void {
    for (const e of examples) {
      const awake = Object.entries(e.contributions);
      if (awake.length < 2) continue; // сравнивать не с кем
      const before = awake.reduce((sum, [id]) => sum + this.weight(id), 0);
      let after = 0;
      for (const [id, p] of awake) {
        const loss = (p - e.label) ** 2;
        this.weights[id] = this.weight(id) * Math.exp(-this.eta * loss * Math.min(e.weight, 4));
        after += this.weights[id];
      }
      const floor = (this.minShare * before) / awake.length;
      for (const [id] of awake) this.weights[id] = Math.max((this.weights[id] * before) / after, floor);
    }
  }

  exportState(): unknown {
    return { weights: { ...this.weights } };
  }

  importState(state: unknown): void {
    const s = state as { weights?: Record<string, number> } | undefined;
    if (s?.weights && typeof s.weights === 'object') this.weights = { ...s.weights };
  }

  reset(): void {
    this.weights = {};
  }
}
