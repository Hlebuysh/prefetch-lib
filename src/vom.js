// Предиктор переменного порядка (Variable-order Markov model).
//
// Модель фиксированного порядка N вынуждена выбирать между специфичностью
// контекста и его наполненностью: при росте N пространство состояний растёт
// экспоненциально, и большинство контекстов наблюдается один-два раза.
// Здесь одновременно поддерживаются все порядки от 0 (популярность страницы)
// до K, а при предсказании используется наиболее длинный контекст, набравший
// достаточную статистику — либо взвешенная смесь порядков.
//
// Соответствует классу ALL-Kth-order марковских моделей с отбором контекста
// по поддержке (Deshpande, Karypis, 2004).

const ORDER0 = ''; // ключ безусловного распределения (популярность)

export class VariableOrderPredictor {
  /**
   * @param {import('./storage.js').TransitionStore} store
   * @param {object} config  markovOrder (=K), minSupport, blend, interpolationAlpha
   */
  constructor(store, config) {
    this.store = store;
    this.config = config;
  }

  /** Ключ контекста длины k: последние k URL истории. k = 0 — общий контекст. */
  stateKey(history, k) {
    if (k <= 0) return ORDER0;
    return history.slice(-k).join(' > ');
  }

  /** Максимальный порядок, доступный при данной длине истории. */
  _maxOrder(history) {
    return Math.min(this.config.markovOrder ?? 1, history.length);
  }

  /**
   * Регистрирует переход во всех порядках сразу: один наблюдаемый переход
   * обновляет K+1 контекстов, поэтому модель любого порядка обучается
   * за один проход по логу.
   */
  learn(history, nextUrl) {
    for (let k = this._maxOrder(history); k >= 0; k--) {
      this.store.record(this.stateKey(history, k), nextUrl);
    }
  }

  /**
   * Полное распределение вероятностей следующего ресурса.
   * @param {string[]} history
   * @returns {{candidates: {url: string, probability: number}[], order: number,
   *            support: number, confidence: number}}
   *   order      — порядок фактически использованного контекста;
   *   support    — число наблюдений этого контекста;
   *   confidence — вероятность лидирующего кандидата.
   */
  distribution(history) {
    const probs =
      this.config.blend === 'interpolate'
        ? this._interpolated(history)
        : this._backoff(history);

    const candidates = Object.entries(probs.map)
      .map(([url, probability]) => ({ url, probability }))
      .sort((a, b) => b.probability - a.probability);

    return {
      candidates,
      order: probs.order,
      support: probs.support,
      confidence: candidates.length ? candidates[0].probability : 0,
    };
  }

  /**
   * Отступ по порядку: берётся самый длинный контекст с поддержкой не ниже
   * minSupport. Если такого нет — самый длинный из наблюдавшихся вообще.
   */
  _backoff(history) {
    let fallback = null;
    for (let k = this._maxOrder(history); k >= 0; k--) {
      const state = this.stateKey(history, k);
      const support = this.store.support(state);
      if (support === 0) continue;
      if (support >= (this.config.minSupport ?? 1)) {
        return { map: this._normalize(state, support), order: k, support };
      }
      if (!fallback) fallback = { state, order: k, support };
    }
    if (!fallback) return { map: {}, order: -1, support: 0 };
    return {
      map: this._normalize(fallback.state, fallback.support),
      order: fallback.order,
      support: fallback.support,
    };
  }

  /**
   * Рекурсивное сглаживание: P_k = λ_k·f_k + (1 − λ_k)·P_{k−1},
   * где λ_k = n_k / (n_k + α) — доверие к контексту длины k по его поддержке.
   * Редкий длинный контекст не отбрасывается целиком, а лишь получает малый
   * вес, что снижает провал качества на «холодных» состояниях.
   */
  _interpolated(history) {
    const alpha = this.config.interpolationAlpha ?? 2;
    const maxOrder = this._maxOrder(history);

    let map = {};
    let order = -1;
    let support = 0;

    for (let k = 0; k <= maxOrder; k++) {
      const state = this.stateKey(history, k);
      const n = this.store.support(state);
      if (n === 0) continue;
      order = k;
      support = n;

      const lambda = k === 0 ? 1 : n / (n + alpha);
      const observed = this._normalize(state, n);
      const blended = {};
      for (const url in map) blended[url] = (1 - lambda) * map[url];
      for (const url in observed) {
        blended[url] = (blended[url] || 0) + lambda * observed[url];
      }
      map = blended;
    }
    return { map, order, support };
  }

  /** Частоты контекста, нормированные в вероятности. */
  _normalize(state, total) {
    const outgoing = this.store.getOutgoing(state);
    const map = {};
    for (const url in outgoing) map[url] = outgoing[url] / total;
    return map;
  }

  /**
   * Кандидаты по фиксированному порогу вероятности — интерфейс,
   * совместимый с MarkovPredictor (используется как baseline-режим).
   */
  predict(history) {
    return this.distribution(history)
      .candidates.filter((c) => c.probability >= this.config.probabilityThreshold)
      .slice(0, this.config.maxConcurrentPrefetch);
  }
}
