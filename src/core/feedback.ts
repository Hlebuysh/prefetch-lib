import type { CombinerExample, Feedback, LabeledExample, Prediction, ScoredCandidate } from '../types.ts';

/** Один такт конвейера: что предсказала каждая модель и что получилось после объединения. */
export interface Round {
  ts: number;
  perPredictor: ReadonlyMap<string, readonly Prediction[]>;
  scored: readonly ScoredCandidate[];
}

export interface RoundLogOptions {
  /** Сколько последних тактов хранить целиком (моменты перед кликом). */
  recent?: number;
  /** Размер равномерной выборки из более ранних тактов (фон без клика). */
  sampled?: number;
  random?: () => number;
}

/**
 * Журнал тактов текущего просмотра с ограниченной памятью.
 *
 * Последние `recent` тактов хранятся полностью — в них сигнал о приближении
 * клика. Вытесненные такты попадают в резервуарную выборку размера `sampled`
 * (алгоритм R), которая равномерно представляет всё остальное время на
 * странице. Так модель видит и «за секунду до клика», и «пользователь читает».
 */
export class RoundLog {
  private readonly recent: Round[] = [];
  private readonly reservoir: Round[] = [];
  private evicted = 0;
  private readonly recentSize: number;
  private readonly sampledSize: number;
  private readonly random: () => number;

  constructor(options: RoundLogOptions = {}) {
    this.recentSize = options.recent ?? 8;
    this.sampledSize = options.sampled ?? 8;
    this.random = options.random ?? Math.random;
  }

  get lastTs(): number {
    return this.recent.length ? this.recent[this.recent.length - 1].ts : -Infinity;
  }

  push(round: Round): void {
    this.recent.push(round);
    if (this.recent.length <= this.recentSize) return;
    const old = this.recent.shift()!;
    this.evicted += 1;
    if (this.reservoir.length < this.sampledSize) {
      this.reservoir.push(old);
    } else {
      const j = Math.floor(this.random() * this.evicted);
      if (j < this.sampledSize) this.reservoir[j] = old;
    }
  }

  rounds(): Round[] {
    return [...this.reservoir, ...this.recent].sort((a, b) => a.ts - b.ts);
  }

  clear(): void {
    this.recent.length = 0;
    this.reservoir.length = 0;
    this.evicted = 0;
  }
}

export interface LabelOptions {
  /** Горизонты моделей: id → мс (по умолчанию бесконечность). */
  horizons?: ReadonlyMap<string, number>;
  /** Сколько отрицательных примеров оставлять на модель в каждом такте. */
  negativesPerRound?: number;
  random?: () => number;
}

/**
 * Размечает такты просмотра по фактическому исходу.
 *
 * Положительный пример — предсказание для URL, на который пользователь
 * действительно перешёл (в пределах горизонта модели). Если модель в этом
 * такте высказывалась, но нужный URL не назвала, добавляется «промах» с
 * вероятностью 0 — он учитывается в метриках качества.
 *
 * Отрицательных примеров на порядки больше, поэтому они прореживаются
 * случайной выборкой, а оставшиеся получают вес n/k. Взвешенная сумма
 * потерь остаётся несмещённой оценкой потерь по полной выборке —
 * стандартный приём при обучении моделей клика (McMahan et al., 2013).
 */
export function labelRounds(
  rounds: readonly Round[],
  outcome: Feedback['outcome'],
  options: LabelOptions = {},
): Feedback {
  const k = options.negativesPerRound ?? 6;
  const random = options.random ?? Math.random;
  const examples: Record<string, LabeledExample[]> = {};
  const combined: CombinerExample[] = [];

  for (const round of rounds) {
    const leadMs = Math.max(0, outcome.ts - round.ts);

    for (const [id, predictions] of round.perPredictor) {
      const horizon = options.horizons?.get(id) ?? Infinity;
      const target = leadMs <= horizon ? outcome.url : null;
      const out = (examples[id] ??= []);
      const negatives: Prediction[] = [];
      let found = false;
      for (const p of predictions) {
        if (p.url === target) {
          found = true;
          out.push({ url: p.url, probability: p.probability, features: p.features, label: 1, weight: 1, leadMs });
        } else {
          negatives.push(p);
        }
      }
      if (target !== null && !found) out.push({ url: target, probability: 0, label: 1, weight: 1, leadMs });
      for (const [p, weight] of sample(negatives, k, random)) {
        out.push({ url: p.url, probability: p.probability, features: p.features, label: 0, weight, leadMs });
      }
    }

    if (!round.scored.length) continue;
    const negatives: ScoredCandidate[] = [];
    let found = false;
    for (const s of round.scored) {
      if (s.url === outcome.url) {
        found = true;
        combined.push({ url: s.url, probability: s.probability, label: 1, weight: 1, contributions: s.contributions });
      } else {
        negatives.push(s);
      }
    }
    if (outcome.url !== null && !found) combined.push({ url: outcome.url, probability: 0, label: 1, weight: 1, contributions: {} });
    for (const [s, weight] of sample(negatives, k, random)) {
      combined.push({ url: s.url, probability: s.probability, label: 0, weight, contributions: s.contributions });
    }
  }

  return { outcome, examples, combined };
}

/** Случайная выборка `k` элементов без возвращения; каждому — вес n/k. */
function sample<T>(items: T[], k: number, random: () => number): [T, number][] {
  const n = items.length;
  if (n <= k) return items.map((item) => [item, 1]);
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(random() * (n - i));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items.slice(0, k).map((item) => [item, n / k]);
}
