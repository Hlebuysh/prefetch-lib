// Критерий полезности предзагрузки.
//
// Отбор кандидатов по одному лишь порогу вероятности игнорирует цену ошибки:
// промах по лёгкому документу на Wi-Fi и промах по тяжёлому документу на 3G
// в режиме экономии трафика стоят по-разному, а порог для них один. Здесь
// решение принимается по ожидаемой полезности
//
//     U = p · G − (1 − p) · C,
//
// где G — выигрыш от своевременной загрузки (сэкономленная задержка, мс),
// C — штраф за ошибочно израсходованный трафик (в том же мс-эквиваленте).
// Предзагрузка выполняется при U > 0 с приоритизацией по убыванию U
// в пределах бюджета на навигацию.

const EFFECTIVE_TYPE_DEFAULTS = {
  'slow-2g': { rttMs: 2000, downlinkMbps: 0.05 },
  '2g': { rttMs: 1400, downlinkMbps: 0.25 },
  '3g': { rttMs: 270, downlinkMbps: 1.5 },
  '4g': { rttMs: 100, downlinkMbps: 10 },
};

/** Снимок сетевого контекста из Network Information API (с запасными значениями). */
export function readNetworkContext(nav = globalThis.navigator) {
  const conn = nav?.connection;
  const effectiveType = conn?.effectiveType || '4g';
  const defaults = EFFECTIVE_TYPE_DEFAULTS[effectiveType] || EFFECTIVE_TYPE_DEFAULTS['4g'];
  return {
    effectiveType,
    saveData: Boolean(conn?.saveData),
    rttMs: conn?.rtt ?? defaults.rttMs,
    downlinkMbps: conn?.downlink ?? defaults.downlinkMbps,
  };
}

/**
 * Оценка объёма ресурса. До первой фактической загрузки размер неизвестен,
 * поэтому используется среднее по наблюдениям Resource Timing, а при их
 * отсутствии — значение по умолчанию из конфигурации.
 */
export class ResourceSizeModel {
  constructor(defaultBytes) {
    this.defaultBytes = defaultBytes;
    this.stats = new Map(); // url -> { n, sum }
  }

  observe(url, bytes) {
    if (!(bytes > 0)) return;
    const s = this.stats.get(url) || { n: 0, sum: 0 };
    s.n += 1;
    s.sum += bytes;
    this.stats.set(url, s);
  }

  estimate(url) {
    const s = this.stats.get(url);
    return s ? s.sum / s.n : this.defaultBytes;
  }
}

export class UtilitySelector {
  /**
   * @param {object} config
   * @param {ResourceSizeModel} sizeModel
   */
  constructor(config, sizeModel = new ResourceSizeModel(config.defaultResourceBytes)) {
    this.config = config;
    this.sizeModel = sizeModel;
  }

  /** Выигрыш: задержка, которую снимет успешная предзагрузка, мс. */
  gain(bytes, net) {
    const transferMs = (bytes * 8) / (net.downlinkMbps * 1e6) * 1000;
    return (this.config.uxWeight ?? 1) * (net.rttMs + transferMs);
  }

  /** Штраф за ошибочную загрузку: цена трафика в мс-эквиваленте. */
  cost(bytes, net) {
    const table = this.config.costPerMegabyteMs;
    const perMb = table[net.effectiveType] ?? table['4g'];
    const multiplier = net.saveData ? this.config.saveDataCostMultiplier : 1;
    return perMb * multiplier * (bytes / (1024 * 1024));
  }

  /**
   * Пороговая вероятность, при которой U = 0: p* = C / (G + C).
   * Заменяет фиксированный порог конфигурации — он здесь вычисляется
   * из объёма ресурса и условий сети, а не задаётся константой.
   */
  breakEvenProbability(url, net = readNetworkContext()) {
    const bytes = this.sizeModel.estimate(url);
    const g = this.gain(bytes, net);
    const c = this.cost(bytes, net);
    return g + c === 0 ? 1 : c / (g + c);
  }

  /** Полезность одного кандидата с раскрытой оценкой её составляющих. */
  evaluate(candidate, net) {
    const bytes = this.sizeModel.estimate(candidate.url);
    const g = this.gain(bytes, net);
    const c = this.cost(bytes, net);
    const p = candidate.probability;
    return { ...candidate, bytes, gain: g, cost: c, utility: p * g - (1 - p) * c };
  }

  /**
   * Отбирает кандидатов с положительной полезностью в пределах бюджета.
   * @param {{url: string, probability: number}[]} candidates
   * @param {object} net  сетевой контекст (readNetworkContext)
   */
  select(candidates, net = readNetworkContext()) {
    const scored = candidates
      .map((c) => this.evaluate(c, net))
      .filter((c) => c.utility > 0)
      .sort((a, b) => b.utility - a.utility);

    const chosen = [];
    let spent = 0;
    for (const c of scored) {
      if (chosen.length >= this.config.maxConcurrentPrefetch) break;
      if (spent + c.bytes > this.config.prefetchBudgetBytes) continue;
      spent += c.bytes;
      chosen.push({ ...c, eagerness: this.eagerness(c), strategy: this.strategy(c) });
    }
    return chosen;
  }

  /**
   * Уровень нетерпеливости для Speculation Rules. Полезность решает, грузить
   * ли ресурс вообще; уверенность решает, насколько рано браузеру начинать.
   */
  eagerness(c) {
    if (c.probability >= 0.7) return 'immediate';
    if (c.probability >= 0.45) return 'eager';
    if (c.probability >= 0.25) return 'moderate';
    return 'conservative';
  }

  /** Повышение до prerender для кандидатов с высокой полезностью. */
  strategy(c) {
    const threshold = this.config.prerenderUtilityMs;
    if (threshold != null && c.utility >= threshold) return 'prerender';
    return this.config.strategy;
  }
}
