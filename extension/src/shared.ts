// Общий код фонового воркера, контент-скрипта и всплывающего окна:
// настройки, каталог модулей и протокол сообщений.

import {
  HedgeCombiner,
  HoverHeuristicPredictor,
  MarkovPredictor,
  MaxCombiner,
  ModelRegistry,
  NoisyOrCombiner,
  StackingCombiner,
  UtilityPolicy,
  createLinkGeometryPredictor,
  createPointerPredictor,
  type Combiner,
  type Feedback,
  type MetricsSnapshot,
  type MetricsSummary,
  type Predictor,
  type RecordedView,
  type RegistrySnapshot,
  type StateStore,
  type ViewResult,
} from '../../src/index.ts';
import type { StoredTrace } from './traces.ts';

// ───────────────────────────── Каталог модулей ─────────────────────────────

/**
 * Каталог моделей расширения. Чтобы добавить модель, достаточно новой записи:
 * она появится в настройках, начнёт получать телеметрию и обратную связь,
 * а её состояние будет сохраняться вместе с остальными.
 */
export const MODEL_CATALOG = {
  markov: {
    title: 'История переходов',
    hint: 'Марковская модель 2-го порядка по навигации',
    create: (): Predictor => new MarkovPredictor({ order: 2 }),
  },
  geometry: {
    title: 'Геометрия ссылок',
    hint: 'Размер и положение ссылки, время на странице',
    create: (): Predictor => createLinkGeometryPredictor(),
  },
  pointer: {
    title: 'Траектория курсора',
    hint: 'Направление, скорость и замедление мыши',
    create: (): Predictor => createPointerPredictor(),
  },
  hover: {
    title: 'Эвристика наведения',
    hint: 'Наведение 200 мс или нажатие — базовая линия',
    create: (): Predictor => new HoverHeuristicPredictor(),
  },
} as const;

export type ModelKey = keyof typeof MODEL_CATALOG;
export const MODEL_KEYS = Object.keys(MODEL_CATALOG) as ModelKey[];

export const COMBINERS = {
  max: { title: 'Максимум', create: (): Combiner => new MaxCombiner() },
  'noisy-or': { title: 'Noisy-OR', create: (): Combiner => new NoisyOrCombiner() },
  hedge: { title: 'Hedge (онлайн-веса)', create: (): Combiner => new HedgeCombiner() },
  stacking: { title: 'Стекинг (мета-модель)', create: (): Combiner => new StackingCombiner({ predictorIds: MODEL_KEYS }) },
} as const;

export type CombinerKey = keyof typeof COMBINERS;

// ───────────────────────────── Настройки ─────────────────────────────

export interface Settings {
  enabled: boolean;
  /** Теневой режим: предсказывать и считать метрики, но ничего не загружать. */
  dryRun: boolean;
  models: Record<ModelKey, boolean>;
  combiner: CombinerKey;
  /** Бережливость политики (см. UtilityPolicy). */
  thrift: number;
  /**
   * Механизм загрузки: `auto` — Speculation Rules API с откатом на `<link>`,
   * `link` — всегда `<link rel="prefetch">` (если в браузере отключена
   * предзагрузка страниц, правила молча игнорируются).
   */
  mechanism: 'auto' | 'link';
  allowPrerender: boolean;
  /** Сохранять размеченные примеры для офлайн-анализа. */
  collectDataset: boolean;
  /**
   * Записывать просмотры целиком (курсор, геометрия ссылок, решения, исход) —
   * материал для офлайн-сравнения моделей. Адреса сохраняются только в виде
   * солёных хешей.
   */
  collectTraces: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  dryRun: false,
  models: { markov: true, geometry: true, pointer: true, hover: true },
  combiner: 'max',
  thrift: 2,
  mechanism: 'auto',
  allowPrerender: false,
  collectDataset: false,
  collectTraces: false,
};

export const KEYS = {
  settings: 'webprefetch.settings',
  models: 'webprefetch.models',
  stats: 'webprefetch.stats',
  dataset: 'webprefetch.dataset',
  trails: 'webprefetch.trails',
  traces: 'webprefetch.traces',
  salt: 'webprefetch.salt',
} as const;

/** Длина истории вкладки. */
export const MAX_TRAIL = 8;

/** Переходы, начатые из адресной строки или закладок, не продолжают цепочку навигации. */
export const FRESH_START = new Set<string>(['typed', 'auto_bookmark', 'generated', 'keyword', 'keyword_generated', 'start_page']);

export async function loadSettings(): Promise<Settings> {
  const stored = (await chrome.storage.local.get(KEYS.settings))[KEYS.settings] as Partial<Settings> | undefined;
  return { ...DEFAULT_SETTINGS, ...stored, models: { ...DEFAULT_SETTINGS.models, ...stored?.models } };
}

export function saveSettings(settings: Settings): Promise<void> {
  return chrome.storage.local.set({ [KEYS.settings]: settings });
}

/** Собрать реестр по настройкам: все модели каталога, выключенные — в состоянии disabled. */
export function buildRegistry(settings: Settings, store?: StateStore): ModelRegistry {
  const registry = new ModelRegistry({
    predictors: MODEL_KEYS.map((key) => MODEL_CATALOG[key].create()),
    combiner: COMBINERS[settings.combiner].create(),
    store,
    storageKey: KEYS.models,
  });
  for (const key of MODEL_KEYS) registry.setEnabled(key, settings.models[key]);
  return registry;
}

export function buildPolicy(settings: Settings): UtilityPolicy {
  return new UtilityPolicy({
    thrift: settings.thrift,
    actions: settings.allowPrerender ? ['preconnect', 'prefetch', 'prerender'] : ['preconnect', 'prefetch'],
  });
}

/** Зерно случайности движка: номер документа есть в записи, поэтому обучение на странице можно повторить. */
export const documentSeed = (doc: string): number => parseInt(doc.slice(0, 8), 16);

// ───────────────────────────── Протокол сообщений ─────────────────────────────

/** Подтверждённые браузером факты о загрузке страницы (Navigation Timing). */
export interface PageLoadReport {
  /** Нормализованный адрес загруженной страницы. */
  url: string;
  /** Документ взят из буфера предзагрузки (deliveryType = navigational-prefetch). */
  prefetched: boolean;
  /** Страница была отрисована заранее (activationStart > 0). */
  prerendered: boolean;
  /** Время до первого байта с точки зрения пользователя, мс. */
  ttfbMs: number;
}

export type Message =
  | { type: 'hello' }
  | { type: 'feedback'; feedback: Feedback; metrics: MetricsSnapshot }
  | { type: 'page-load'; report: PageLoadReport }
  | { type: 'trace'; view: RecordedView }
  | { type: 'trace-result'; doc: string; seq: number; result: ViewResult }
  | { type: 'stats' }
  | { type: 'export' }
  | { type: 'reset' };

export interface HelloResponse {
  settings: Settings;
  snapshot: RegistrySnapshot;
  /** История вкладки, включая текущую страницу. */
  trail: string[];
}

export interface LoadStats {
  total: number;
  prefetched: number;
  prerendered: number;
  ttfbSumPrefetched: number;
  ttfbSumOther: number;
}

export interface StatsResponse {
  summary: MetricsSummary;
  loads: LoadStats;
  /** Доли веса моделей в ансамбле (для комбинатора Hedge). */
  shares?: Record<string, number>;
  datasetSize: number;
  tracesSize: number;
  markovContexts: number;
}

/** Версия формата экспорта; 2 — обезличены все разделы, а не только `traces`. */
export const EXPORT_FORMAT = 2;

export interface ExportResponse {
  format: typeof EXPORT_FORMAT;
  extensionVersion: string;
  exportedAt: string;
  settings: Settings;
  models: RegistrySnapshot;
  metrics: MetricsSnapshot;
  loads: LoadStats;
  dataset: Feedback[];
  /** Записанные просмотры. */
  traces: StoredTrace[];
}
