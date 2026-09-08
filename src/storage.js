// Хранилище статистики переходов между страницами.
// Реализует персистентность матрицы переходов марковской модели.
// В библиотеке используется localStorage; в расширении заменяется
// на chrome.storage (см. extension/background.js).

export class TransitionStore {
  /**
   * @param {string} key       ключ хранения
   * @param {Storage} backend  объект с интерфейсом get/set (по умолчанию localStorage)
   * @param {{autoPersist?: boolean}} options
   */
  constructor(key, backend = globalThis.localStorage, options = {}) {
    this.key = key;
    this.backend = backend;
    // При офлайн-прогоне логов запись идёт миллионами вызовов, и сохранение
    // на каждом переходе доминирует над временем самой модели.
    this.autoPersist = options.autoPersist ?? true;
    // Структура: { "fromState": { "toUrl": count, ... }, ... }
    this.transitions = this._load();
  }

  _load() {
    try {
      const raw = this.backend?.getItem(this.key);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      console.warn('[webprefetch] не удалось загрузить статистику переходов', e);
      return {};
    }
  }

  persist() {
    try {
      this.backend?.setItem(this.key, JSON.stringify(this.transitions));
    } catch (e) {
      console.warn('[webprefetch] не удалось сохранить статистику переходов', e);
    }
  }

  /** Зарегистрировать переход from -> to. */
  record(from, to) {
    if (!this.transitions[from]) this.transitions[from] = {};
    this.transitions[from][to] = (this.transitions[from][to] || 0) + 1;
    if (this.autoPersist) this.persist();
  }

  /** Вернуть карту переходов { url: count } из состояния from. */
  getOutgoing(from) {
    return this.transitions[from] || {};
  }

  /** Суммарное число наблюдений состояния from (поддержка контекста). */
  support(from) {
    const out = this.transitions[from];
    if (!out) return 0;
    let n = 0;
    for (const k in out) n += out[k];
    return n;
  }

  clear() {
    this.transitions = {};
    this.persist();
  }
}
