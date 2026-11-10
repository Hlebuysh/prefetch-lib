import type { Decision, EffectiveType, Environment, Policy, ScoredCandidate, SpeculationAction } from '../types.ts';
import { isPrefetchable, sameOrigin } from '../core/url.ts';

const RANK: Record<SpeculationAction, number> = { preconnect: 1, prefetch: 2, prerender: 3 };
const LOWER: Record<SpeculationAction, SpeculationAction | null> = { prerender: 'prefetch', prefetch: 'preconnect', preconnect: null };
const NETWORK_RANK: Record<EffectiveType, number> = { 'slow-2g': 0, '2g': 1, '3g': 2, '4g': 3 };

/** Ограничения, общие для всех политик: они про безопасность и бюджет, а не про выгоду. */
export interface GuardOptions {
  /** Разрешённые действия. По умолчанию без prerender: он исполняет скрипты страницы. */
  actions?: readonly SpeculationAction[];
  /** Максимум спекуляций каждого вида за один просмотр страницы. */
  limits?: Partial<Record<SpeculationAction, number>>;
  /** Худший тип соединения, при котором спекуляции ещё разрешены. */
  minEffectiveType?: EffectiveType;
  /**
   * Загружать заранее только страницы своего источника. Для чужих источников
   * остаётся preconnect: он не раскрывает URL и не тянет за собой cookie.
   */
  sameOriginOnly?: boolean;
  /** Дополнительный фильтр URL (например, исключить раздел сайта). */
  filter?: (url: string) => boolean;
}

const DEFAULT_LIMITS: Record<SpeculationAction, number> = { preconnect: 4, prefetch: 6, prerender: 1 };

/**
 * Общий каркас политики: `choose` отвечает на вопрос «какое действие оправдано
 * при такой вероятности», а каркас применяет ограничения — режим экономии
 * трафика, тип сети, лимиты, same-origin и чёрный список URL.
 */
export function decideWithGuards(
  scored: readonly ScoredCandidate[],
  env: Environment,
  active: ReadonlyMap<string, SpeculationAction>,
  choose: (probability: number, env: Environment) => SpeculationAction | null,
  options: GuardOptions = {},
): Decision[] {
  // Пользователь просил экономить трафик либо вкладка в фоне — не спекулируем вовсе.
  if (env.saveData || !env.visible) return [];
  const minNet = NETWORK_RANK[options.minEffectiveType ?? '3g'];
  if (env.effectiveType && NETWORK_RANK[env.effectiveType] < minNet) return [];

  const allowed = new Set(options.actions ?? ['preconnect', 'prefetch']);
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const used: Record<SpeculationAction, number> = { preconnect: 0, prefetch: 0, prerender: 0 };
  const warmOrigins = new Set<string>();
  for (const [url, action] of active) {
    used[action] += 1;
    warmOrigins.add(originOf(url));
  }
  warmOrigins.add(originOf(env.pageUrl));

  const decisions: Decision[] = [];
  const ordered = [...scored].sort((a, b) => b.probability - a.probability);
  for (const s of ordered) {
    if (!isPrefetchable(s.url, env.pageUrl)) continue;
    if (options.filter && !options.filter(s.url)) continue;

    let action = choose(s.probability, env);
    if (action && (options.sameOriginOnly ?? true) && !sameOrigin(s.url, env.pageUrl)) action = 'preconnect';
    // Спуск к более дешёвому действию, если желаемое запрещено или исчерпан лимит.
    while (action && (!allowed.has(action) || used[action] >= limits[action])) action = LOWER[action];
    if (!action) continue;

    const current = active.get(s.url);
    if (current && RANK[current] >= RANK[action]) continue;
    if (action === 'preconnect') {
      // Соединение с источником уже установлено или устанавливается.
      if (warmOrigins.has(originOf(s.url))) continue;
    }
    warmOrigins.add(originOf(s.url));
    used[action] += 1;
    decisions.push({ url: s.url, action, probability: s.probability });
  }
  return decisions;
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

// ───────────────────────────── Пороговая политика ─────────────────────────────

export interface ThresholdPolicyOptions extends GuardOptions {
  thresholds?: Partial<Record<SpeculationAction, number>>;
}

/**
 * Простейшая политика: фиксированный порог вероятности на каждое действие.
 * Базовая линия для сравнения и понятный вариант для ручной настройки.
 */
export class ThresholdPolicy implements Policy {
  private readonly thresholds: Record<SpeculationAction, number>;
  private readonly guards: GuardOptions;

  constructor(options: ThresholdPolicyOptions = {}) {
    this.thresholds = { preconnect: 0.1, prefetch: 0.3, prerender: 0.8, ...options.thresholds };
    this.guards = options;
  }

  decide(scored: readonly ScoredCandidate[], env: Environment, active: ReadonlyMap<string, SpeculationAction>): Decision[] {
    const choose = (p: number): SpeculationAction | null =>
      p >= this.thresholds.prerender ? 'prerender' : p >= this.thresholds.prefetch ? 'prefetch' : p >= this.thresholds.preconnect ? 'preconnect' : null;
    return decideWithGuards(scored, env, active, choose, this.guards);
  }
}

// ───────────────────────────── Политика ожидаемой полезности ─────────────────────────────

export interface ActionEconomics {
  /** Сколько миллисекунд ожидания экономит действие, если переход состоялся. */
  benefitMs: number;
  /** Сколько килобайт тратится впустую, если перехода не было. */
  costKb: number;
}

export interface UtilityPolicyOptions extends GuardOptions {
  economics?: Partial<Record<SpeculationAction, Partial<ActionEconomics>>>;
  /**
   * Бережливость k ≥ 0 — единственный «регулятор» компромисса между скоростью
   * и трафиком. k = 0: трафик бесплатен (загружать всё с p > 0); чем больше k,
   * тем выше требуемая уверенность. По умолчанию 2: при типичной оценке канала,
   * которую браузер сообщает до накопления собственных измерений (≈1,5 Мбит/с),
   * порог prefetch близок к 0,5 — уровню уверенности «курсор задержался на ссылке».
   */
  thrift?: number;
  /** Пропускная способность, если браузер её не сообщает, Мбит/с. */
  defaultDownlinkMbps?: number;
}

/**
 * Оценки по умолчанию. Стоимость — медианы HTTP Archive (Web Almanac 2025):
 * HTML-документ ≈ 35 КБ, страница целиком ≈ 2.4 МБ; preconnect — рукопожатие
 * TCP + TLS. Выигрыш — характерные времена: установка соединения, получение
 * документа, полная отрисовка.
 */
const DEFAULT_ECONOMICS: Record<SpeculationAction, ActionEconomics> = {
  preconnect: { benefitMs: 100, costKb: 2 },
  prefetch: { benefitMs: 400, costKb: 35 },
  prerender: { benefitMs: 1500, costKb: 2400 },
};

/**
 * Политика на основе ожидаемой полезности.
 *
 * Действие a при вероятности перехода p приносит
 *
 *     U(a) = p · B_a − (1 − p) · λ · C_a,
 *
 * где B_a — сэкономленное время, C_a — впустую потраченный трафик, а λ —
 * «цена» килобайта в миллисекундах. Выбирается действие с наибольшей
 * положительной полезностью; условие U(a) > 0 даёт порог
 *
 *     p*_a = λ·C_a / (B_a + λ·C_a).
 *
 * λ = k · 8 / downlink: время, которое лишний килобайт занимает канал,
 * умноженное на бережливость k. Поэтому на медленной сети пороги растут
 * сами собой, без отдельных правил для 3G.
 */
export class UtilityPolicy implements Policy {
  private readonly economics: Record<SpeculationAction, ActionEconomics>;
  private readonly thrift: number;
  private readonly defaultDownlink: number;
  private readonly guards: GuardOptions;

  constructor(options: UtilityPolicyOptions = {}) {
    this.economics = {
      preconnect: { ...DEFAULT_ECONOMICS.preconnect, ...options.economics?.preconnect },
      prefetch: { ...DEFAULT_ECONOMICS.prefetch, ...options.economics?.prefetch },
      prerender: { ...DEFAULT_ECONOMICS.prerender, ...options.economics?.prerender },
    };
    this.thrift = options.thrift ?? 2;
    this.defaultDownlink = options.defaultDownlinkMbps ?? 10;
    this.guards = options;
  }

  /** Цена килобайта λ в текущих условиях, мс/КБ. */
  kbPriceMs(env: Pick<Environment, 'downlinkMbps'>): number {
    const downlink = env.downlinkMbps && env.downlinkMbps > 0 ? env.downlinkMbps : this.defaultDownlink;
    return (this.thrift * 8) / downlink;
  }

  /** Ожидаемая полезность действия, мс. */
  utility(action: SpeculationAction, probability: number, env: Pick<Environment, 'downlinkMbps'>): number {
    const { benefitMs, costKb } = this.economics[action];
    return probability * benefitMs - (1 - probability) * this.kbPriceMs(env) * costKb;
  }

  /** Порог вероятности p*, выше которого действие окупается. */
  threshold(action: SpeculationAction, env: Pick<Environment, 'downlinkMbps'>): number {
    const { benefitMs, costKb } = this.economics[action];
    const cost = this.kbPriceMs(env) * costKb;
    return cost / (benefitMs + cost);
  }

  decide(scored: readonly ScoredCandidate[], env: Environment, active: ReadonlyMap<string, SpeculationAction>): Decision[] {
    const choose = (p: number): SpeculationAction | null => {
      let best: SpeculationAction | null = null;
      let bestUtility = 0;
      for (const action of ['preconnect', 'prefetch', 'prerender'] as const) {
        const u = this.utility(action, p, env);
        if (u > bestUtility) {
          best = action;
          bestUtility = u;
        }
      }
      return best;
    };
    return decideWithGuards(scored, env, active, choose, this.guards);
  }
}
