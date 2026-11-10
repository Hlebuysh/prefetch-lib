import type { Prediction, PredictionContext, Predictor, TelemetryEvent } from '../types.ts';

export interface MarkovOptions {
  id?: string;
  /** Максимальный порядок модели: сколько последних страниц образуют контекст. */
  order?: number;
  /** Минимальное число наблюдений контекста, при котором ему доверяют. */
  minSupport?: number;
  /**
   * Псевдосчётчик «неизвестного исхода»: p = c / (n + prior). Не даёт модели
   * утверждать p = 1 по единственному наблюдению.
   */
  prior?: number;
  /** Множитель забывания (0 < decay ≤ 1), применяется к контексту при каждом его наблюдении. */
  decay?: number;
  /** Предел числа контекстов; при превышении удаляются самые редкие. */
  maxContexts?: number;
  /** Сколько кандидатов возвращать. */
  topK?: number;
}

type Counts = Record<string, Record<string, number>>;

const SEP = '\n';

/**
 * Марковская модель навигации переменного порядка.
 *
 * Для каждого контекста — последних 1…k страниц — хранит счётчики следующих
 * переходов. Предсказание берётся по самому длинному контексту с достаточной
 * поддержкой, иначе модель отступает к более короткому (схема «all-Kth-order»,
 * Pitkow & Pirolli, 1999; Deshpande & Karypis, 2004). Это сочетает точность
 * высоких порядков с покрытием первого.
 *
 * Обучается потоково по событиям `navigation`, без учителя: кандидатами
 * могут быть и страницы, на которые с текущей нет ссылки.
 */
export class MarkovPredictor implements Predictor {
  readonly id: string;
  readonly consumes = ['navigation'] as const;
  private counts: Counts = {};
  private readonly order: number;
  private readonly minSupport: number;
  private readonly prior: number;
  private readonly decay: number;
  private readonly maxContexts: number;
  private readonly topK: number;

  constructor(options: MarkovOptions = {}) {
    this.id = options.id ?? 'markov';
    this.order = Math.max(1, options.order ?? 2);
    this.minSupport = options.minSupport ?? 2;
    this.prior = options.prior ?? 1;
    this.decay = options.decay ?? 1;
    this.maxContexts = options.maxContexts ?? 4000;
    this.topK = options.topK ?? 5;
  }

  /** Число контекстов в модели (для диагностики). */
  get size(): number {
    return Object.keys(this.counts).length;
  }

  observe(event: TelemetryEvent): void {
    if (event.kind !== 'navigation') return;
    const { url, trail, type } = event.data;
    // replace не создаёт записи в истории, а возврат назад-вперёд браузер обслуживает
    // из bfcache — предсказывать такие переходы для предзагрузки незачем.
    if (type === 'replace' || type === 'traverse' || !trail.length || trail[trail.length - 1] === url) return;
    this.learnTransition(trail, url);
  }

  /** Учесть переход `history → next` для всех порядков от 1 до k. */
  learnTransition(history: readonly string[], next: string): void {
    for (let o = 1; o <= Math.min(this.order, history.length); o++) {
      const key = history.slice(-o).join(SEP);
      const row = (this.counts[key] ??= {});
      if (this.decay < 1) for (const u of Object.keys(row)) row[u] *= this.decay;
      row[next] = (row[next] ?? 0) + 1;
    }
    if (this.size > this.maxContexts) this.prune();
  }

  predict(ctx: Pick<PredictionContext, 'history'>): Prediction[] {
    const history = ctx.history;
    for (let o = Math.min(this.order, history.length); o >= 1; o--) {
      const row = this.counts[history.slice(-o).join(SEP)];
      if (!row) continue;
      const total = Object.values(row).reduce((a, b) => a + b, 0);
      // Самому короткому контексту доверяем всегда: лучше оценка, чем ничего.
      if (total < this.minSupport && o > 1) continue;
      const current = history[history.length - 1];
      return Object.entries(row)
        .filter(([url]) => url !== current)
        .map(([url, c]) => ({ url, probability: c / (total + this.prior) }))
        .sort((a, b) => b.probability - a.probability)
        .slice(0, this.topK);
    }
    return [];
  }

  /** Удалить 10 % контекстов с наименьшим числом наблюдений. */
  private prune(): void {
    const totals = Object.entries(this.counts).map(
      ([key, row]) => [key, Object.values(row).reduce((a, b) => a + b, 0)] as const,
    );
    totals.sort((a, b) => a[1] - b[1]);
    for (const [key] of totals.slice(0, Math.ceil(totals.length * 0.1))) delete this.counts[key];
  }

  exportState(): unknown {
    return { order: this.order, counts: this.counts };
  }

  importState(state: unknown): void {
    const s = state as { counts?: Counts } | undefined;
    if (s?.counts && typeof s.counts === 'object') this.counts = s.counts;
  }

  reset(): void {
    this.counts = {};
  }
}
