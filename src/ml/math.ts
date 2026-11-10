/** Числовые примитивы, общие для моделей и метрик. */

const EPS = 1e-6;

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export function sigmoid(z: number): number {
  return 1 / (1 + Math.exp(-clamp(z, -30, 30)));
}

/** Обратная к сигмоиде; аргумент отсекается от 0 и 1. */
export function logit(p: number): number {
  const q = clamp(p, EPS, 1 - EPS);
  return Math.log(q / (1 - q));
}

/** Логарифмическая потеря одного предсказания. */
export function logLoss(p: number, label: 0 | 1): number {
  const q = clamp(p, EPS, 1 - EPS);
  return label === 1 ? -Math.log(q) : -Math.log(1 - q);
}

/** Детерминированный генератор псевдослучайных чисел (mulberry32) для воспроизводимых экспериментов. */
export function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
