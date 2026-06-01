// Исполнитель префетчинга.
// Преобразует предсказания предиктора в фактические директивы загрузки.
// Поддерживает два механизма:
//   1. Speculation Rules API (Chromium) — prefetch/prerender;
//   2. fallback на <link rel="prefetch"> для остальных браузеров.

export class Prefetcher {
  constructor(config) {
    this.config = config;
    this.active = new Set(); // уже запрошенные URL (защита от дублей)
    this._supportsSpeculationRules = this._detectSpeculationRules();
  }

  _detectSpeculationRules() {
    return (
      typeof HTMLScriptElement !== 'undefined' &&
      HTMLScriptElement.supports &&
      HTMLScriptElement.supports('speculationrules')
    );
  }

  /**
   * Проверка сетевых условий перед префетчингом (адаптивность).
   * @returns {boolean} разрешён ли префетчинг сейчас
   */
  networkAllows() {
    const conn = navigator.connection;
    if (!conn) return true; // нет данных — не ограничиваем
    if (this.config.respectSaveData && conn.saveData) return false;
    const ranks = { 'slow-2g': 0, '2g': 1, '3g': 2, '4g': 3 };
    const min = ranks[this.config.minEffectiveType] ?? 3;
    return (ranks[conn.effectiveType] ?? 3) >= min;
  }

  /**
   * Запустить префетчинг для списка кандидатов.
   * @param {{url: string, probability: number}[]} candidates
   */
  prefetch(candidates) {
    if (!this.networkAllows()) return;
    const fresh = candidates.filter((c) => !this.active.has(c.url));
    if (fresh.length === 0) return;

    if (this._supportsSpeculationRules) {
      this._viaSpeculationRules(fresh);
    } else {
      fresh.forEach((c) => this._viaLinkTag(c.url));
    }
    fresh.forEach((c) => this.active.add(c.url));
  }

  _viaSpeculationRules(candidates) {
    const rules = {
      [this.config.strategy]: [
        { source: 'list', urls: candidates.map((c) => c.url) },
      ],
    };
    const script = document.createElement('script');
    script.type = 'speculationrules';
    script.textContent = JSON.stringify(rules);
    document.head.appendChild(script);
  }

  _viaLinkTag(url) {
    const link = document.createElement('link');
    link.rel = 'prefetch';
    link.href = url;
    document.head.appendChild(link);
  }

  reset() {
    this.active.clear();
  }
}
