import type { Combiner, Environment, EffectiveType, Executor, Policy, Predictor, Sensor, StateStore } from './types.ts';
import { PrefetchEngine, type EngineOptions } from './core/engine.ts';
import { ModelRegistry } from './core/registry.ts';
import { DomExecutor } from './executors/dom.ts';
import { UtilityPolicy, type UtilityPolicyOptions } from './policy/policy.ts';
import { HoverHeuristicPredictor } from './predictors/hover.ts';
import { createLinkGeometryPredictor } from './predictors/link-geometry.ts';
import { MarkovPredictor } from './predictors/markov.ts';
import { createPointerPredictor } from './predictors/pointer.ts';
import { DomLinkSource, LinkInteractionSensor } from './sensors/links.ts';
import { NavigationSensor, type NavigationSensorOptions } from './sensors/navigation.ts';
import { LifecycleSensor, PointerSensor, ScrollSensor } from './sensors/pointer.ts';
import { WebStorageStore } from './storage/stores.ts';

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: EffectiveType;
  downlink?: number;
}

/** Условия исполнения по данным браузера (Network Information API, видимость вкладки). */
export function browserEnvironment(): Omit<Environment, 'pageUrl'> {
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  return {
    saveData: conn?.saveData ?? false,
    effectiveType: conn?.effectiveType,
    downlinkMbps: conn?.downlink,
    visible: document.visibilityState === 'visible',
  };
}

/** Стандартный набор моделей: история переходов, геометрия ссылок, курсор и эвристика наведения. */
export function defaultPredictors(): Predictor[] {
  return [new MarkovPredictor(), createLinkGeometryPredictor(), createPointerPredictor(), new HoverHeuristicPredictor()];
}

/** Стандартный набор сенсоров. Работать будут только те, чьи данные нужны моделям. */
export function defaultSensors(navigation: NavigationSensorOptions = {}): Sensor[] {
  return [
    new NavigationSensor(navigation),
    new LifecycleSensor(),
    new LinkInteractionSensor(),
    new PointerSensor(),
    new ScrollSensor(),
  ];
}

export interface WebPrefetchOptions {
  /** Модели вместо стандартного набора. */
  predictors?: Predictor[];
  combiner?: Combiner;
  /** Политика целиком либо параметры стандартной политики ожидаемой полезности. */
  policy?: Policy | UtilityPolicyOptions;
  executor?: Executor;
  sensors?: Sensor[];
  /** Хранилище состояния моделей; `null` — не сохранять. */
  store?: StateStore | null;
  navigation?: NavigationSensorOptions;
  engine?: Partial<Omit<EngineOptions, 'registry' | 'policy' | 'executor' | 'sensors' | 'candidates'>>;
}

/**
 * Собирает готовый к работе движок для страницы сайта:
 *
 *   const engine = createWebPrefetch();
 *   await engine.start();
 *
 * Любую часть конвейера можно заменить через параметры или позже,
 * через `engine.registry`.
 */
export function createWebPrefetch(options: WebPrefetchOptions = {}): PrefetchEngine {
  const registry = new ModelRegistry({
    predictors: options.predictors ?? defaultPredictors(),
    combiner: options.combiner,
    store: options.store === null ? undefined : (options.store ?? new WebStorageStore()),
  });
  const policy = options.policy && 'decide' in options.policy ? options.policy : new UtilityPolicy(options.policy);
  return new PrefetchEngine({
    registry,
    policy,
    executor: options.executor ?? new DomExecutor(),
    sensors: options.sensors ?? defaultSensors(options.navigation),
    candidates: new DomLinkSource(),
    environment: browserEnvironment,
    viewport: () => ({ width: innerWidth, height: innerHeight }),
    ...options.engine,
  });
}
