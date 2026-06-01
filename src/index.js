// Публичный API библиотеки WebPrefetch.
// Связывает трекер навигации, предиктор поведения и исполнитель префетчинга
// в единый конвейр: наблюдение -> обучение -> предсказание -> предзагрузка.

import { DEFAULT_CONFIG } from './config.js';
import { TransitionStore } from './storage.js';
import { MarkovPredictor } from './predictor.js';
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
    this.predictor = deps.predictor || new MarkovPredictor(this.store, this.config);
    this.prefetcher = deps.prefetcher || new Prefetcher(this.config);
    this.tracker = deps.tracker || new NavigationTracker();
    this._debounce = null;
    this._lastHistory = [];
    this.metrics = { predicted: 0, hits: 0, wasted: 0 };
  }

  /** Запуск конвейера префетчинга. */
  start() {
    this.tracker.onNavigate((url, history) => this._onNavigate(url, history));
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
      const candidates = this.predictor.predict(history);
      this.metrics.predicted += candidates.length;
      this._lastCandidates = candidates;
      this.prefetcher.prefetch(candidates);
    }, this.config.predictionDebounceMs);
  }

  _updateHitMetrics(actualUrl) {
    const cands = this._lastCandidates || [];
    if (!cands.length) return;
    if (cands.some((c) => c.url === actualUrl)) this.metrics.hits += 1;
    this.metrics.wasted += cands.filter((c) => c.url !== actualUrl).length;
  }

  /** Текущие метрики качества (hit ratio, waste ratio). */
  getMetrics() {
    const { predicted, hits, wasted } = this.metrics;
    return {
      ...this.metrics,
      hitRatio: predicted ? hits / predicted : 0,
      wasteRatio: predicted ? wasted / predicted : 0,
    };
  }
}

export { DEFAULT_CONFIG, MarkovPredictor, Prefetcher, NavigationTracker, TransitionStore };
