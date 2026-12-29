/**
 * Контракты модулей WebPrefetch.
 *
 * Библиотека — это конвейер из заменяемых модулей:
 *
 *   Sensor → TelemetryBus → Predictor[] → Combiner → Policy → Executor
 *                 ↑______________ обратная связь (Feedback) ______________|
 *
 * Каждый интерфейс ниже — точка расширения. Ядро (src/core) зависит только
 * от этих контрактов и не знает о конкретных моделях, DOM или браузерных API.
 */

// ───────────────────────────── Телеметрия ─────────────────────────────

/**
 * Реестр видов телеметрии: «имя события → форма данных».
 * Сторонний модуль добавляет свой вид через declaration merging:
 *
 *   declare module 'webprefetch' {
 *     interface TelemetryMap { gaze: { x: number; y: number } }
 *   }
 */
export interface TelemetryMap {
  /** Переход на страницу. `trail` — предыдущие URL вкладки (от старых к новым). */
  navigation: { url: string; type: 'load' | 'push' | 'replace' | 'traverse'; trail: string[] };
  /** Положение курсора в координатах вьюпорта (прореженная выборка). */
  pointer: { x: number; y: number };
  /** Положение и скорость прокрутки (px и px/с). */
  scroll: { y: number; velocity: number };
  /** Курсор или фокус вошёл в ссылку / покинул её. */
  'link-hover': { url: string; phase: 'enter' | 'leave'; element?: number };
  /** Нажатие (pointerdown / touchstart) на ссылке — ещё не клик. */
  'link-press': { url: string; element?: number };
  /** Клик по ссылке: фактический исход для обучения. */
  'link-click': { url: string; element?: number };
  /** Ссылку открыли в другой вкладке или окне: текущий просмотр продолжается. */
  'link-open': { url: string; element?: number };
  /** Жизненный цикл документа. */
  lifecycle: { phase: 'visible' | 'hidden' | 'pagehide' };
}

export type TelemetryKind = keyof TelemetryMap;

export type TelemetryEvent<K extends TelemetryKind = TelemetryKind> = {
  [P in K]: { kind: P; ts: number; data: TelemetryMap[P] };
}[K];

export type TelemetryEmit = <K extends TelemetryKind>(kind: K, data: TelemetryMap[K], ts?: number) => void;

/** Источник телеметрии. Единственный тип модуля, которому разрешён DOM. */
export interface Sensor {
  readonly id: string;
  /** Какие виды событий порождает — движок включает только нужные моделям сенсоры. */
  readonly produces: readonly TelemetryKind[];
  start(emit: TelemetryEmit): void;
  stop(): void;
}

/** Доступ моделей к накопленной телеметрии (кольцевые буферы по видам). */
export interface TelemetryView {
  last<K extends TelemetryKind>(kind: K): TelemetryEvent<K> | undefined;
  /** События вида `kind` с меткой времени не раньше `fromTs`, от старых к новым. */
  since<K extends TelemetryKind>(kind: K, fromTs: number): TelemetryEvent<K>[];
}

// ───────────────────────────── Кандидаты ─────────────────────────────

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Ссылка на странице — потенциальная цель перехода. */
export interface LinkCandidate {
  /** Нормализованный URL (ключ кандидата во всём конвейере). */
  url: string;
  /** Геометрия в координатах вьюпорта; отсутствует, если ссылка не измерена. */
  rect?: Rect;
  inViewport: boolean;
  sameOrigin: boolean;
  /** Номер элемента в документе: различает ссылки с одинаковым адресом. Моделям не нужен. */
  element?: number;
  /** Место в структуре страницы; есть, только если источник его измеряет. */
  traits?: LinkTraits;
}

export type LinkArea = 'none' | 'nav' | 'header' | 'main' | 'aside' | 'footer';

/** Признаки ссылки из разметки страницы, известные до любого действия пользователя. */
export interface LinkTraits {
  /** Ближайшая смысловая область страницы. */
  area: LinkArea;
  /** Место среди одинаковых соседних блоков, с нуля, и их число (1 — списка нет). Большие значения ограничены. */
  position: number;
  siblings: number;
  textLength: number;
  image: boolean;
  /** Внутри заголовка или содержит его. */
  heading: boolean;
  paragraph: boolean;
  table: boolean;
  article: boolean;
}

/** Почему ссылки больше нет среди кандидатов: ушла из вьюпорта или скрыта, удалена из DOM, не вошла в лимит. */
export type AbsenceReason = 'hidden' | 'removed' | 'limit';

/** Поставщик кандидатов (в браузере — обход якорей DOM). */
export interface CandidateSource {
  start?(): void;
  stop?(): void;
  collect(): LinkCandidate[];
  /** Причина исчезновения элемента, который был в предыдущем сборе. */
  absence?(element: number): AbsenceReason | undefined;
}

// ───────────────────────────── Предсказание ─────────────────────────────

/** Всё, что модель может использовать для предсказания в данный момент. */
export interface PredictionContext {
  now: number;
  /** Текущий нормализованный URL. */
  url: string;
  /** История вкладки, включая текущую страницу (от старых к новым). */
  history: readonly string[];
  /** Время с момента открытия текущей страницы, мс. */
  dwellMs: number;
  viewport: { width: number; height: number };
  candidates: readonly LinkCandidate[];
  telemetry: TelemetryView;
}

export interface Prediction {
  url: string;
  /** Оценка вероятности перехода на `url` в пределах горизонта модели, [0, 1]. */
  probability: number;
  /** Вектор признаков, из которого получена оценка: вернётся в `learn()` с меткой. */
  features?: number[];
}

/** Размеченное предсказание: то, что модель выдала, и то, что произошло на деле. */
export interface LabeledExample {
  url: string;
  probability: number;
  features?: number[];
  label: 0 | 1;
  /** Вес примера (компенсирует прореживание отрицательных примеров). */
  weight: number;
  /** Сколько мс прошло от предсказания до исхода. */
  leadMs: number;
}

/**
 * Модель предсказания. Обязателен только `predict`; остальное — возможности,
 * которые движок использует при наличии:
 *  - `observe` — потоковое обучение без учителя (например, счётчики переходов);
 *  - `learn` — дообучение с учителем по размеченным собственным предсказаниям;
 *  - `exportState` / `importState` — сохранение, перенос и замена весов.
 */
export interface Predictor {
  readonly id: string;
  /** Виды телеметрии, необходимые модели. */
  readonly consumes?: readonly TelemetryKind[];
  /**
   * Горизонт предсказания, мс. Пример считается положительным, только если
   * переход случился не позже чем через `horizonMs` после предсказания.
   * По умолчанию — до конца просмотра страницы.
   */
  readonly horizonMs?: number;
  observe?(event: TelemetryEvent): void;
  predict(ctx: PredictionContext): Prediction[];
  learn?(examples: LabeledExample[]): void;
  exportState?(): unknown;
  importState?(state: unknown): void;
  /** Забыть всё выученное и вернуться к начальному состоянию. */
  reset?(): void;
}

// ───────────────────────────── Комбинирование ─────────────────────────────

export interface ScoredCandidate {
  url: string;
  probability: number;
  /** Вклад каждой модели: id → её оценка (отсутствует, если модель промолчала). */
  contributions: Record<string, number>;
}

export interface CombinerExample {
  url: string;
  /** Итоговая оценка ансамбля на момент предсказания. */
  probability: number;
  label: 0 | 1;
  weight: number;
  contributions: Record<string, number>;
}

/** Объединяет оценки нескольких моделей в одну вероятность на URL. */
export interface Combiner {
  readonly id: string;
  combine(perPredictor: ReadonlyMap<string, readonly Prediction[]>): ScoredCandidate[];
  learn?(examples: CombinerExample[]): void;
  exportState?(): unknown;
  importState?(state: unknown): void;
  /** Забыть всё выученное и вернуться к начальному состоянию. */
  reset?(): void;
}

// ───────────────────────────── Решение и исполнение ─────────────────────────────

/** Спекулятивные действия по возрастанию стоимости и выигрыша. */
export type SpeculationAction = 'preconnect' | 'prefetch' | 'prerender';

export interface Decision {
  url: string;
  action: SpeculationAction;
  probability: number;
}

export type EffectiveType = 'slow-2g' | '2g' | '3g' | '4g';

/** Условия, в которых принимается решение. */
export interface Environment {
  saveData: boolean;
  effectiveType?: EffectiveType;
  /** Оценка пропускной способности, Мбит/с. */
  downlinkMbps?: number;
  visible: boolean;
  /** URL текущей страницы — для проверки same-origin. */
  pageUrl: string;
}

/**
 * Политика: превращает вероятности в действия с учётом цены ошибки.
 * `active` — уже выполненные в текущем просмотре спекуляции; политика
 * возвращает только новые действия и повышения (prefetch → prerender).
 */
export interface Policy {
  decide(scored: readonly ScoredCandidate[], env: Environment, active: ReadonlyMap<string, SpeculationAction>): Decision[];
}

/** Исполнитель: единственный модуль, порождающий сетевую активность. */
export interface Executor {
  execute(decisions: readonly Decision[]): void;
  /** Отменить спекуляции текущего просмотра (при уходе со страницы в SPA). */
  reset(): void;
}

// ───────────────────────────── Обратная связь и хранение ─────────────────────────────

/**
 * Итог одного просмотра страницы. Сериализуем в JSON, поэтому его можно
 * переслать в другой контекст (в расширении — из страницы в фоновый воркер),
 * где обучаются «главные» экземпляры моделей.
 */
export interface Feedback {
  outcome: { pageUrl: string; url: string | null; ts: number };
  /** Размеченные предсказания по моделям: id → примеры. */
  examples: Record<string, LabeledExample[]>;
  combined: CombinerExample[];
}

export type MaybePromise<T> = T | Promise<T>;

/** Хранилище состояния моделей (ключ → JSON-значение). */
export interface StateStore {
  load(key: string): MaybePromise<unknown>;
  save(key: string, value: unknown): MaybePromise<void>;
}

/** Источник времени и таймеров; подменяется в тестах. */
export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
