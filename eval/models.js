// Сравниваемые модели офлайн-стенда.
//
// Каждая модель предоставляет единый интерфейс:
//   rank(history)   -> полное ранжирование кандидатов (для метрик @k);
//   select(history) -> кандидаты, фактически отправляемые на предзагрузку;
//   learn(history, next), observeSize(url, bytes).
// Разделение rank/select позволяет отдельно измерять качество модели
// поведения и качество правила отбора.

import { TransitionStore } from '../src/storage.js';
import { MarkovPredictor } from '../src/predictor.js';
import { VariableOrderPredictor } from '../src/vom.js';
import { UtilitySelector, ResourceSizeModel } from '../src/utility.js';
import { DEFAULT_CONFIG } from '../src/config.js';

let storeSeq = 0;
const freshStore = () => {
  const m = new Map();
  return new TransitionStore(`eval:${storeSeq++}`, {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => m.set(k, v),
  }, { autoPersist: false });
};

class BaseModel {
  constructor(name, config) {
    this.name = name;
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.store = freshStore();
    this.sizeModel = new ResourceSizeModel(this.config.defaultResourceBytes);
    this.selector = new UtilitySelector(this.config, this.sizeModel);
  }

  observeSize(url, bytes) {
    this.sizeModel.observe(url, bytes);
  }

  learn(history, next) {
    this.predictor.learn(history, next);
  }

  rank(history) {
    return this.predictor.distribution
      ? this.predictor.distribution(history).candidates
      : this.predictor.predict(history);
  }

  /** Число состояний модели — прокси для оценки ресурсопотребления. */
  size() {
    return Object.keys(this.store.transitions).length;
  }
}

/** Контроль: префетчинг не выполняется. */
export class NoPrefetch extends BaseModel {
  constructor() {
    super('без префетчинга', {});
    this.predictor = new VariableOrderPredictor(this.store, this.config);
  }
  rank() {
    return [];
  }
  select() {
    return [];
  }
}

/** Наивная эвристика: топ-k самых популярных страниц сайта. */
export class Popularity extends BaseModel {
  constructor(config = {}) {
    super('популярность (топ-k)', { ...config, markovOrder: 0 });
    this.predictor = new VariableOrderPredictor(this.store, { ...this.config, markovOrder: 0 });
  }
  select(history) {
    return this.rank(history).slice(0, this.config.maxConcurrentPrefetch);
  }
}

/** Базовая модель: марковская цепь 1-го порядка с порогом вероятности. */
export class MarkovThreshold extends BaseModel {
  constructor(order = 1, config = {}) {
    super(`марков ${order}-го порядка + порог`, { ...config, markovOrder: order });
    this.predictor = new MarkovPredictor(this.store, this.config);
  }
  rank(history) {
    const state = this.predictor.stateKey(history);
    const outgoing = this.store.getOutgoing(state);
    const total = this.store.support(state);
    if (!total) return [];
    return Object.entries(outgoing)
      .map(([url, c]) => ({ url, probability: c / total }))
      .sort((a, b) => b.probability - a.probability);
  }
  select(history) {
    return this.predictor.predict(history);
  }
}

/** Модель переменного порядка с тем же пороговым правилом отбора. */
export class VomThreshold extends BaseModel {
  constructor(config = {}) {
    super('VOM + порог', config);
    this.predictor = new VariableOrderPredictor(this.store, this.config);
  }
  select(history) {
    return this.predictor.predict(history);
  }
}

/** Предлагаемое решение: модель переменного порядка + критерий полезности. */
export class VomUtility extends BaseModel {
  constructor(config = {}) {
    super('VOM + полезность', config);
    this.predictor = new VariableOrderPredictor(this.store, this.config);
  }
  select(history, net) {
    return this.selector.select(this.rank(history), net);
  }
}

/** Абляция: критерий полезности поверх модели фиксированного порядка. */
export class MarkovUtility extends MarkovThreshold {
  constructor(order = 1, config = {}) {
    super(order, config);
    this.name = `марков ${order}-го порядка + полезность`;
  }
  select(history, net) {
    return this.selector.select(this.rank(history), net);
  }
}

/** Верхняя граница: безошибочный прогноз (используется как ориентир). */
export class Oracle extends BaseModel {
  constructor() {
    super('оракул (верхняя граница)', {});
    this.predictor = new VariableOrderPredictor(this.store, this.config);
  }
  setActual(url) {
    this._actual = url;
  }
  select() {
    return this._actual ? [{ url: this._actual, probability: 1 }] : [];
  }
}

/**
 * Фабрики стандартного набора моделей. Возвращаются именно фабрики: стенд
 * делает прогрев (JIT), после которого модели нужно создавать заново с
 * пустым состоянием.
 */
export function defaultModels(config = {}) {
  return [
    () => new NoPrefetch(),
    () => new Popularity(config),
    () => new MarkovThreshold(1, config),
    () => new MarkovThreshold(2, config),
    () => new VomThreshold(config),
    () => new MarkovUtility(1, config),
    () => new VomUtility(config),
    () => new Oracle(),
  ];
}
