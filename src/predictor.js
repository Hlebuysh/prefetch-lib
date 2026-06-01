// Предиктор поведения пользователя.
// Реализует марковскую модель переходов: на основе текущего состояния
// (последовательности из markovOrder последних URL) вычисляет
// распределение вероятностей следующих ресурсов.

export class MarkovPredictor {
  /**
   * @param {TransitionStore} store  хранилище статистики переходов
   * @param {object} config          конфигурация (markovOrder, probabilityThreshold)
   */
  constructor(store, config) {
    this.store = store;
    this.config = config;
  }

  /**
   * Формирует ключ состояния из истории навигации.
   * Для модели первого порядка это последний URL,
   * для высших порядков — конкатенация последних N URL.
   * @param {string[]} history
   * @returns {string}
   */
  stateKey(history) {
    const n = this.config.markovOrder;
    return history.slice(-n).join(' > ');
  }

  /**
   * Предсказывает наиболее вероятные следующие ресурсы.
   * @param {string[]} history   история посещённых URL (по возрастанию времени)
   * @returns {{url: string, probability: number}[]} отсортировано по убыванию вероятности
   */
  predict(history) {
    const state = this.stateKey(history);
    const outgoing = this.store.getOutgoing(state);
    const total = Object.values(outgoing).reduce((a, b) => a + b, 0);
    if (total === 0) return [];

    return Object.entries(outgoing)
      .map(([url, count]) => ({ url, probability: count / total }))
      .filter((c) => c.probability >= this.config.probabilityThreshold)
      .sort((a, b) => b.probability - a.probability)
      .slice(0, this.config.maxConcurrentPrefetch);
  }

  /** Зафиксировать наблюдаемый переход для дообучения модели. */
  learn(history, nextUrl) {
    const state = this.stateKey(history);
    this.store.record(state, nextUrl);
  }
}
