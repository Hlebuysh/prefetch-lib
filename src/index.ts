/**
 * WebPrefetch — модульная библиотека предиктивной предзагрузки.
 *
 * Модуль не обращается к DOM при импорте: ядро, модели, комбинаторы и
 * политики работают в любом JS-окружении (страница, воркер, Node.js).
 * Браузерные API используются только сенсорами, DomExecutor и
 * `createWebPrefetch` — в момент создания или запуска.
 */

export type * from './types.ts';

// Ядро
export { PrefetchEngine, type EngineOptions, type EngineEvents, type RoundReport } from './core/engine.ts';
export { ModelRegistry, type RegistryOptions, type RegistrySnapshot } from './core/registry.ts';
export { TelemetryBus } from './core/telemetry.ts';
export { RoundLog, labelRounds, type Round } from './core/feedback.ts';
export {
  Metrics,
  ENSEMBLE_ID,
  emptyMetrics,
  mergeMetrics,
  summarize,
  type MetricsSnapshot,
  type MetricsSummary,
  type ModelMetrics,
} from './core/metrics.ts';
export { normalizeUrl, isPrefetchable, sameOrigin } from './core/url.ts';

// Модели
export { MarkovPredictor, type MarkovOptions } from './predictors/markov.ts';
export { FeaturePredictor, type FeatureExtractor, type FeaturePredictorOptions } from './predictors/feature.ts';
export { createLinkGeometryPredictor, linkGeometryExtractor } from './predictors/link-geometry.ts';
export { createPointerPredictor, pointerKinematicsExtractor } from './predictors/pointer.ts';
export { HoverHeuristicPredictor, type HoverHeuristicOptions } from './predictors/hover.ts';
export { OnlineLogisticRegression, type OnlineModel, type LogisticOptions } from './ml/logistic.ts';
export { seededRandom, sigmoid, logit, logLoss } from './ml/math.ts';

// Комбинаторы
export { MaxCombiner, NoisyOrCombiner } from './combiners/static.ts';
export { HedgeCombiner, type HedgeOptions } from './combiners/hedge.ts';
export { StackingCombiner, type StackingOptions } from './combiners/stacking.ts';

// Политики и исполнители
export {
  ThresholdPolicy,
  UtilityPolicy,
  decideWithGuards,
  type GuardOptions,
  type ThresholdPolicyOptions,
  type UtilityPolicyOptions,
  type ActionEconomics,
} from './policy/policy.ts';
export { DomExecutor, RecordingExecutor, type DomExecutorOptions } from './executors/dom.ts';

// Запись просмотров для офлайн-анализа
export {
  TraceRecorder,
  anonymizeAddresses,
  anonymizeView,
  RECORDED_TELEMETRY,
  type RecordedView,
  type RecordedLink,
  type RecordedStep,
  type RecordedConditions,
  type RecordedLayout,
  type ViewResult,
  type TraceRecorderOptions,
} from './recording/trace.ts';

// Сенсоры и хранилища
export { NavigationSensor, type NavigationSensorOptions } from './sensors/navigation.ts';
export { PointerSensor, ScrollSensor, LifecycleSensor } from './sensors/pointer.ts';
export { linkTraits, type TraitElement } from './sensors/traits.ts';
export { LinkInteractionSensor, DomLinkSource, type DomLinkSourceOptions } from './sensors/links.ts';
export { MemoryStore, WebStorageStore } from './storage/stores.ts';

// Готовая сборка для браузера
export {
  createWebPrefetch,
  browserEnvironment,
  defaultPredictors,
  defaultSensors,
  type WebPrefetchOptions,
} from './browser.ts';
