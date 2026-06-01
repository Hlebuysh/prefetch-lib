// Трекер навигации.
// Отслеживает переходы пользователя как в классических MPA (по событию
// загрузки документа), так и в SPA (через History API: pushState/replaceState
// и событие popstate). Поддерживает историю состояний для марковской модели.

export class NavigationTracker {
  constructor() {
    this.history = [];
    this._listeners = [];
    this._patchHistoryApi();
  }

  /** Текущий нормализованный URL (без хэша и query-мусора). */
  static normalize(url) {
    try {
      const u = new URL(url, location.href);
      return u.origin + u.pathname;
    } catch {
      return url;
    }
  }

  onNavigate(cb) {
    this._listeners.push(cb);
  }

  _emit(url) {
    const norm = NavigationTracker.normalize(url);
    this.history.push(norm);
    this._listeners.forEach((cb) => cb(norm, this.history.slice()));
  }

  /** Перехват History API для отслеживания SPA-навигации. */
  _patchHistoryApi() {
    const wrap = (type) => {
      const orig = history[type];
      history[type] = function (...args) {
        const ret = orig.apply(this, args);
        window.dispatchEvent(new Event('webprefetch:navigate'));
        return ret;
      };
    };
    wrap('pushState');
    wrap('replaceState');
    window.addEventListener('popstate', () =>
      window.dispatchEvent(new Event('webprefetch:navigate'))
    );
    window.addEventListener('webprefetch:navigate', () =>
      this._emit(location.href)
    );
  }

  /** Старт трекинга с регистрацией текущей страницы. */
  start() {
    this._emit(location.href);
  }
}
