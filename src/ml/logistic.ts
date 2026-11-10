import { sigmoid } from './math.ts';

/**
 * Бинарная модель с инкрементальным обучением — контракт «лёгкой модели»
 * для FeaturePredictor. Любая реализация (персептрон, наивный Байес,
 * обёртка над ONNX/TF.js) подключается без изменений в остальном коде.
 */
export interface OnlineModel {
  predict(x: readonly number[]): number;
  update(x: readonly number[], label: 0 | 1, weight?: number): void;
  exportState(): unknown;
  importState(state: unknown): void;
  reset(): void;
}

export interface LogisticOptions {
  /** Начальные веса — априорные знания, с которыми модель работает до обучения. */
  weights?: readonly number[];
  bias?: number;
  /** Базовый шаг обучения AdaGrad. */
  learningRate?: number;
  /** Коэффициент L2-регуляризации (притягивает веса к начальным, а не к нулю). */
  l2?: number;
  /**
   * Начальное значение накопителя AdaGrad. При нуле первый шаг равен learningRate
   * независимо от величины градиента, и модель «шарахается» от первых же примеров;
   * единица делает шаг пропорциональным ошибке.
   */
  initialAccumulator?: number;
}

interface LogisticState {
  w: number[];
  b: number;
  g: number[];
  gb: number;
  n: number;
}

/**
 * Логистическая регрессия с онлайн-обучением (SGD с покоординатным шагом AdaGrad).
 *
 * Один пример обрабатывается за O(d) без хранения выборки, поэтому модель
 * дообучается прямо в браузере. Регуляризация тянет веса к априорным:
 * при малом числе наблюдений поведение остаётся близким к эвристике,
 * зашитой в начальных весах, и постепенно подстраивается под пользователя.
 */
export class OnlineLogisticRegression implements OnlineModel {
  private w: number[];
  private b: number;
  private readonly w0: readonly number[];
  private readonly b0: number;
  /** Накопленные квадраты градиентов (AdaGrad). */
  private g: number[];
  private gb: number;
  private n = 0;
  private readonly lr: number;
  private readonly l2: number;
  private readonly g0: number;

  constructor(dim: number, options: LogisticOptions = {}) {
    this.w0 = options.weights ? options.weights.slice(0, dim) : new Array<number>(dim).fill(0);
    if (this.w0.length !== dim) throw new Error(`ожидалось ${dim} весов, получено ${this.w0.length}`);
    this.b0 = options.bias ?? 0;
    this.w = this.w0.slice();
    this.b = this.b0;
    this.g0 = Math.max(1e-8, options.initialAccumulator ?? 1);
    this.g = new Array<number>(dim).fill(this.g0);
    this.gb = this.g0;
    this.lr = options.learningRate ?? 0.1;
    this.l2 = options.l2 ?? 1e-3;
  }

  /** Число обработанных примеров. */
  get updates(): number {
    return this.n;
  }

  get weights(): readonly number[] {
    return this.w;
  }

  get bias(): number {
    return this.b;
  }

  predict(x: readonly number[]): number {
    let z = this.b;
    for (let i = 0; i < this.w.length; i++) z += this.w[i] * (x[i] ?? 0);
    return sigmoid(z);
  }

  update(x: readonly number[], label: 0 | 1, weight = 1): void {
    const err = (this.predict(x) - label) * weight;
    for (let i = 0; i < this.w.length; i++) {
      const grad = err * (x[i] ?? 0) + this.l2 * (this.w[i] - this.w0[i]);
      this.g[i] += grad * grad;
      this.w[i] -= (this.lr / Math.sqrt(this.g[i])) * grad;
    }
    this.gb += err * err;
    this.b -= (this.lr / Math.sqrt(this.gb)) * err;
    this.n += 1;
  }

  reset(): void {
    this.w = this.w0.slice();
    this.b = this.b0;
    this.g.fill(this.g0);
    this.gb = this.g0;
    this.n = 0;
  }

  exportState(): LogisticState {
    return { w: this.w.slice(), b: this.b, g: this.g.slice(), gb: this.gb, n: this.n };
  }

  importState(state: unknown): void {
    const s = state as Partial<LogisticState> | undefined;
    // Состояние от модели другой размерности игнорируется: так безопасно менять набор признаков.
    if (!s || !Array.isArray(s.w) || s.w.length !== this.w.length) return;
    this.w = s.w.slice();
    this.b = typeof s.b === 'number' ? s.b : this.b0;
    this.g = Array.isArray(s.g) && s.g.length === this.w.length ? s.g.slice() : this.g;
    this.gb = typeof s.gb === 'number' ? s.gb : this.g0;
    this.n = typeof s.n === 'number' ? s.n : 0;
  }
}
