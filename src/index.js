// Публичный API библиотеки WebPrefetch.
// Связывает трекер навигации, предиктор поведения и исполнитель префетчинга
// в единый конвейр: наблюдение -> обучение -> предсказание -> отбор по
// полезности -> предзагрузка.

import { DEFAULT_CONFIG } from './config.js';
import { TransitionStore } from './storage.js';
import { MarkovPredictor } from './predictor.js';
import { VariableOrderPredictor } from './vom.js';
import { UtilitySelector, ResourceSizeModel, readNetworkContext } from './utility.js';
import { Prefetcher } from './prefetcher.js';
import { NavigationTracker } from './tracker.js';

export class WebPrefetch {
  /**
   * @param {Partial<typeof DEFAULT_CONFIG>} userConfig
   * @param {object} deps  внедряемые зависимости (для тестов / расширения)
   */
  constructor(userConfig = {}, deps = {}) {
    this.config = { ...DEFAULT_CONFIG, ...userConfig };
    this.store = deps.store || new TransitionStore(this.config.storageKey);
    this.predictor = deps.predictor || this._createPredictor();
    this.sizeModel = deps.sizeModel || new ResourceSizeModel(this.config.defaultResourceBytes);
    this.selector = deps.selector || new UtilitySelector(this.config, this.sizeModel);
    this.prefetcher = deps.prefetcher || new Prefetcher(this.config);
    this.tracker = deps.tracker || new NavigationTracker();
    this._debounce = null;
    this._lastHistory = [];
    this._lastCandidates = [];
    this.metrics = { navigations: 0, predicted: 0, hits: 0, wasted: 0, bytesUseful: 0, bytesWasted: 0 };
  }

  _createPredictor() {
    return this.config.predictor === 'markov'
      ? new MarkovPredictor(this.store, this.config)
      : new VariableOrderPredictor(this.store, this.config);
  }

  /** Запуск конвейера префетчинга. */
  start() {
    this.tracker.onNavigate((url, history) => this._onNavigate(url, history));
    this._observeResourceSizes();
    this.tracker.start();
  }

  _onNavigate(url, history) {
    // Обучение: предыдущее предсказание сбылось?
    if (this._lastHistory.length) {
      const prevState = this._lastHistory.slice(0, -1);
      this.predictor.learn(prevState, url);
      this._updateHitMetrics(url);
    }
    this._lastHistory = history;
    this.prefetcher.reset();

    // Предсказание с дебаунсом, чтобы не мешать критической отрисовке.
    clearTimeout(this._debounce);
    this._debounce = setTimeout(() => {
      const candidates = this.selectCandidates(history);
      this.metrics.predicted += candidates.length;
      this._lastCandidates = candidates;
      this.prefetcher.prefetch(candidates);
    }, this.config.predictionDebounceMs);
  }

  /**
   * Кандидаты на предзагрузку для заданной истории навигации.
   * При selection === 'utility' порог вероятности заменяется критерием
   * ожидаемой полезности с бюджетным ограничением.
   */
  selectCandidates(history) {
    if (this.config.selection !== 'utility' || !this.predictor.distribution) {
      return this.predictor.predict(history);
    }
    const { candidates } = this.predictor.distribution(history);
    return this.selector.select(candidates, readNetworkContext());
  }

  _updateHitMetrics(actualUrl) {
    this.metrics.navigations += 1;
    const cands = this._lastCandidates || [];
    if (!cands.length) return;
    for (const c of cands) {
      const bytes = c.bytes ?? this.sizeModel.estimate(c.url);
      if (c.url === actualUrl) {
        this.metrics.hits += 1;
        this.metrics.bytesUseful += bytes;
      } else {
        this.metrics.wasted += 1;
        this.metrics.bytesWasted += bytes;
      }
    }
  }

  /** Уточнение оценок объёма ресурсов по фактическим замерам Resource Timing. */
  _observeResourceSizes() {
    if (typeof PerformanceObserver === 'undefined') return;
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.transferSize) {
            this.sizeModel.observe(NavigationTracker.normalize(entry.name), entry.transferSize);
          }
        }
      });
      observer.observe({ type: 'navigation', buffered: true });
      this._sizeObserver = observer;
    } catch {
      // Resource Timing недоступен — остаётся оценка по умолчанию.
    }
  }

  /** Текущие метрики качества (hit ratio, waste ratio, объём трафика). */
  getMetrics() {
    const { predicted, hits, wasted, bytesUseful, bytesWasted } = this.metrics;
    return {
      ...this.metrics,
      hitRatio: predicted ? hits / predicted : 0,
      wasteRatio: predicted ? wasted / predicted : 0,
      byteWasteRatio: bytesUseful + bytesWasted ? bytesWasted / (bytesUseful + bytesWasted) : 0,
    };
  }
}

export {
  DEFAULT_CONFIG,
  MarkovPredictor,
  VariableOrderPredictor,
  UtilitySelector,
  ResourceSizeModel,
  readNetworkContext,
  Prefetcher,
  NavigationTracker,
  TransitionStore,
};
