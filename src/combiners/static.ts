import type { Combiner, Prediction, ScoredCandidate } from '../types.ts';
import { clamp } from '../ml/math.ts';

/** Сводит ответы моделей в таблицу «URL → вклад каждой модели». */
export function gather(perPredictor: ReadonlyMap<string, readonly Prediction[]>): Map<string, Record<string, number>> {
  const table = new Map<string, Record<string, number>>();
  for (const [id, predictions] of perPredictor) {
    for (const p of predictions) {
      let row = table.get(p.url);
      if (!row) table.set(p.url, (row = {}));
      // Если модель назвала URL дважды (две ссылки на одну страницу), берём максимум.
      row[id] = Math.max(row[id] ?? 0, clamp(p.probability, 0, 1));
    }
  }
  return table;
}

/** Собирает итог из таблицы вкладов и функции объединения; сортирует по убыванию. */
export function score(
  table: ReadonlyMap<string, Record<string, number>>,
  fuse: (contributions: Record<string, number>) => number,
): ScoredCandidate[] {
  const out: ScoredCandidate[] = [];
  for (const [url, contributions] of table) {
    out.push({ url, probability: clamp(fuse(contributions), 0, 1), contributions });
  }
  return out.sort((a, b) => b.probability - a.probability);
}

/**
 * Максимум по моделям: «достаточно, чтобы уверена была хотя бы одна».
 * Не требует обучения и не завышает оценку — надёжный вариант по умолчанию.
 */
export class MaxCombiner implements Combiner {
  readonly id = 'max';

  combine(perPredictor: ReadonlyMap<string, readonly Prediction[]>): ScoredCandidate[] {
    return score(gather(perPredictor), (c) => Math.max(...Object.values(c)));
  }
}

/**
 * Noisy-OR: 1 − ∏(1 − pᵢ). Трактует модели как независимые свидетельства
 * в пользу перехода; согласие нескольких моделей усиливает уверенность.
 */
export class NoisyOrCombiner implements Combiner {
  readonly id = 'noisy-or';

  combine(perPredictor: ReadonlyMap<string, readonly Prediction[]>): ScoredCandidate[] {
    return score(gather(perPredictor), (c) => 1 - Object.values(c).reduce((acc, p) => acc * (1 - p), 1));
  }
}
