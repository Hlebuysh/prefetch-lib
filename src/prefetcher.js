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
   * Поля strategy и eagerness задаются на кандидата (см. UtilitySelector);
   * при их отсутствии берутся значения из конфигурации.
   * @param {{url: string, probability: number, strategy?: string, eagerness?: string}[]} candidates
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

  /**
   * Кандидаты с разной нетерпеливостью не могут лежать в одном правиле,
   * поэтому список разбивается по паре (стратегия, eagerness).
   */
  buildRules(candidates) {
    const groups = new Map();
    for (const c of candidates) {
      const strategy = c.strategy || this.config.strategy;
      const eagerness = c.eagerness || 'moderate';
      const key = strategy + '|' + eagerness;
      if (!groups.has(key)) groups.set(key, { strategy, eagerness, urls: [] });
      groups.get(key).urls.push(c.url);
    }
    const rules = {};
    for (const { strategy, eagerness, urls } of groups.values()) {
      (rules[strategy] ||= []).push({ source: 'list', urls, eagerness });
    }
    return rules;
  }

  _viaSpeculationRules(candidates) {
    const script = document.createElement('script');
    script.type = 'speculationrules';
    script.textContent = JSON.stringify(this.buildRules(candidates));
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
