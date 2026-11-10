import type { LabeledExample, LinkCandidate, Prediction, PredictionContext, Predictor, TelemetryKind } from '../types.ts';
import { OnlineLogisticRegression, type LogisticOptions, type OnlineModel } from '../ml/logistic.ts';

/**
 * Извлекатель признаков: превращает телеметрию в числовой вектор для пары
 * «контекст, ссылка-кандидат». Это основной способ добавить в систему
 * новую модель: описать, *что* измерять, а обучение, хранение весов и
 * обратная связь уже реализованы в FeaturePredictor.
 */
export interface FeatureExtractor<Shared = unknown> {
  /** Имена признаков — определяют размерность модели и читаются при анализе весов. */
  readonly names: readonly string[];
  readonly consumes?: readonly TelemetryKind[];
  /**
   * Общая для всех кандидатов часть вычислений (например, скорость курсора).
   * `null` означает, что данных нет и модель в этом такте молчит.
   */
  prepare(ctx: PredictionContext): Shared | null;
  /** Вектор признаков кандидата или `null`, если кандидат вне области модели. */
  extract(candidate: LinkCandidate, ctx: PredictionContext, shared: Shared): number[] | null;
}

export interface FeaturePredictorOptions<Shared> {
  id: string;
  extractor: FeatureExtractor<Shared>;
  /** Собственная модель; по умолчанию — онлайн-логистическая регрессия. */
  model?: OnlineModel;
  /** Параметры модели по умолчанию (начальные веса, шаг обучения). */
  logistic?: LogisticOptions;
  horizonMs?: number;
  /** Ограничение числа оцениваемых ссылок за такт. */
  maxCandidates?: number;
}

/**
 * Универсальная модель «признаки → вероятность клика по ссылке».
 *
 * Для каждого кандидата извлекает признаки, получает оценку модели и
 * возвращает признаки вместе с предсказанием. Когда исход известен, движок
 * присылает те же векторы с метками в `learn()` — модель дообучается без
 * повторного доступа к телеметрии.
 */
export class FeaturePredictor<Shared = unknown> implements Predictor {
  readonly id: string;
  readonly consumes?: readonly TelemetryKind[];
  readonly horizonMs?: number;
  readonly extractor: FeatureExtractor<Shared>;
  readonly model: OnlineModel;
  private readonly maxCandidates: number;

  constructor(options: FeaturePredictorOptions<Shared>) {
    this.id = options.id;
    this.extractor = options.extractor;
    this.consumes = options.extractor.consumes;
    this.horizonMs = options.horizonMs;
    this.maxCandidates = options.maxCandidates ?? 64;
    this.model = options.model ?? new OnlineLogisticRegression(options.extractor.names.length, options.logistic);
  }

  predict(ctx: PredictionContext): Prediction[] {
    const shared = this.extractor.prepare(ctx);
    if (shared === null) return [];
    const out: Prediction[] = [];
    for (const candidate of ctx.candidates) {
      const features = this.extractor.extract(candidate, ctx, shared);
      if (!features) continue;
      out.push({ url: candidate.url, probability: this.model.predict(features), features });
    }
    if (out.length <= this.maxCandidates) return out;
    return out.sort((a, b) => b.probability - a.probability).slice(0, this.maxCandidates);
  }

  learn(examples: LabeledExample[]): void {
    for (const e of examples) {
      if (e.features) this.model.update(e.features, e.label, e.weight);
    }
  }

  exportState(): unknown {
    return { features: this.extractor.names, model: this.model.exportState() };
  }

  importState(state: unknown): void {
    const s = state as { features?: string[]; model?: unknown } | undefined;
    // Веса осмысленны только для того же набора признаков в том же порядке.
    if (!s || !Array.isArray(s.features) || s.features.join('|') !== this.extractor.names.join('|')) return;
    this.model.importState(s.model);
  }

  reset(): void {
    this.model.reset();
  }
}
