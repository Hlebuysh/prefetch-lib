import type {
  Combiner,
  Feedback,
  Prediction,
  PredictionContext,
  Predictor,
  ScoredCandidate,
  StateStore,
  TelemetryEvent,
  TelemetryKind,
} from '../types.ts';
import { MaxCombiner } from '../combiners/static.ts';

export interface RegistryOptions {
  predictors?: Predictor[];
  combiner?: Combiner;
  /** Куда сохранять состояние моделей. Без хранилища реестр работает только в памяти. */
  store?: StateStore;
  storageKey?: string;
}

/** Снимок состояния всех моделей: id модели → её `exportState()`. */
export interface RegistrySnapshot {
  version: 1;
  predictors: Record<string, unknown>;
  combiner?: { id: string; state: unknown };
}

export interface RoundPredictions {
  perPredictor: Map<string, Prediction[]>;
  scored: ScoredCandidate[];
}

/**
 * Реестр моделей — точка, где реализуется «замена и комбинирование».
 *
 * Хранит набор предикторов и комбинатор, раздаёт им телеметрию, собирает
 * предсказания, маршрутизирует обратную связь и сохраняет состояние.
 * Не зависит от DOM, поэтому один и тот же класс работает на странице,
 * в сервис-воркере расширения и в офлайн-симуляции.
 *
 * Состояние отключённой или удалённой модели не теряется: оно остаётся
 * в снимке и подхватывается, когда модель с тем же id регистрируется снова.
 */
export class ModelRegistry {
  private readonly predictors = new Map<string, Predictor>();
  private readonly disabled = new Set<string>();
  /** Состояния моделей, которых сейчас нет в реестре. */
  private parked: Record<string, unknown> = {};
  private combinerImpl: Combiner;
  private readonly store?: StateStore;
  private readonly storageKey: string;

  constructor(options: RegistryOptions = {}) {
    this.combinerImpl = options.combiner ?? new MaxCombiner();
    this.store = options.store;
    this.storageKey = options.storageKey ?? 'webprefetch.models';
    for (const p of options.predictors ?? []) this.register(p);
  }

  // ── состав моделей ──

  register(predictor: Predictor): this {
    if (this.predictors.has(predictor.id)) throw new Error(`модель «${predictor.id}» уже зарегистрирована`);
    this.predictors.set(predictor.id, predictor);
    if (predictor.id in this.parked) {
      predictor.importState?.(this.parked[predictor.id]);
      delete this.parked[predictor.id];
    }
    return this;
  }

  unregister(id: string): boolean {
    const p = this.predictors.get(id);
    if (!p) return false;
    if (p.exportState) this.parked[id] = p.exportState();
    this.predictors.delete(id);
    this.disabled.delete(id);
    return true;
  }

  /** Горячая замена: новая реализация занимает место модели с тем же id. */
  replace(predictor: Predictor, options: { keepState?: boolean } = {}): this {
    this.unregister(predictor.id);
    if (!options.keepState) delete this.parked[predictor.id];
    return this.register(predictor);
  }

  setEnabled(id: string, enabled: boolean): void {
    if (enabled) this.disabled.delete(id);
    else this.disabled.add(id);
  }

  get(id: string): Predictor | undefined {
    return this.predictors.get(id);
  }

  list(): Predictor[] {
    return [...this.predictors.values()];
  }

  get combiner(): Combiner {
    return this.combinerImpl;
  }

  setCombiner(combiner: Combiner): void {
    this.combinerImpl = combiner;
  }

  /** Объединение `consumes` включённых моделей — какие сенсоры нужны. */
  requiredTelemetry(): Set<TelemetryKind> {
    const kinds = new Set<TelemetryKind>();
    for (const p of this.active()) for (const k of p.consumes ?? []) kinds.add(k);
    return kinds;
  }

  private *active(): Iterable<Predictor> {
    for (const p of this.predictors.values()) if (!this.disabled.has(p.id)) yield p;
  }

  // ── работа конвейера ──

  observe(event: TelemetryEvent): void {
    for (const p of this.active()) {
      if (!p.observe) continue;
      if (p.consumes && !p.consumes.includes(event.kind)) continue;
      guarded(p.id, () => p.observe!(event));
    }
  }

  predict(ctx: PredictionContext): RoundPredictions {
    const perPredictor = new Map<string, Prediction[]>();
    for (const p of this.active()) {
      // Ошибка одной модели не должна останавливать остальные.
      const predictions = guarded(p.id, () => p.predict(ctx)) ?? [];
      if (predictions.length) perPredictor.set(p.id, predictions);
    }
    return { perPredictor, scored: this.combinerImpl.combine(perPredictor) };
  }

  learn(feedback: Feedback): void {
    for (const p of this.active()) {
      const examples = feedback.examples[p.id];
      if (p.learn && examples?.length) guarded(p.id, () => p.learn!(examples));
    }
    if (this.combinerImpl.learn && feedback.combined.length) {
      guarded(this.combinerImpl.id, () => this.combinerImpl.learn!(feedback.combined));
    }
  }

  // ── состояние ──

  exportState(): RegistrySnapshot {
    const predictors: Record<string, unknown> = { ...this.parked };
    for (const p of this.predictors.values()) if (p.exportState) predictors[p.id] = p.exportState();
    const snapshot: RegistrySnapshot = { version: 1, predictors };
    if (this.combinerImpl.exportState) {
      snapshot.combiner = { id: this.combinerImpl.id, state: this.combinerImpl.exportState() };
    }
    return snapshot;
  }

  importState(snapshot: unknown): void {
    const s = snapshot as Partial<RegistrySnapshot> | undefined;
    if (!s || s.version !== 1 || !s.predictors) return;
    this.parked = {};
    for (const [id, state] of Object.entries(s.predictors)) {
      const p = this.predictors.get(id);
      if (p) guarded(id, () => p.importState?.(state));
      else this.parked[id] = state;
    }
    if (s.combiner && s.combiner.id === this.combinerImpl.id) {
      guarded(s.combiner.id, () => this.combinerImpl.importState?.(s.combiner!.state));
    }
  }

  async load(): Promise<void> {
    if (!this.store) return;
    this.importState(await this.store.load(this.storageKey));
  }

  save(): Promise<void> | void {
    return this.store?.save(this.storageKey, this.exportState());
  }

  reset(): void {
    this.parked = {};
    for (const p of this.predictors.values()) p.reset?.();
    this.combinerImpl.reset?.();
  }
}

function guarded<T>(id: string, fn: () => T): T | undefined {
  try {
    return fn();
  } catch (error) {
    console.warn(`[webprefetch] модуль «${id}» завершился с ошибкой`, error);
    return undefined;
  }
}
