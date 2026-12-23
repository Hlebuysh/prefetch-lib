import type { Sensor, TelemetryEmit, TelemetryMap } from '../types.ts';
import { normalizeUrl } from '../core/url.ts';

export interface NavigationSensorOptions {
  /**
   * Предыстория вкладки (без текущей страницы). Если не задана, берётся из
   * sessionStorage: так цепочка переходов переживает перезагрузку документа в MPA.
   */
  trail?: string[];
  /** Сохранять историю в sessionStorage. В расширении её ведёт фоновый воркер. */
  persist?: boolean;
  /** Сколько предыдущих страниц помнить. */
  maxTrail?: number;
  storageKey?: string;
}

type NavType = TelemetryMap['navigation']['type'];

/** Минимальное описание Navigation API (ещё не во всех версиях lib.dom). */
interface NavigationLike extends EventTarget {
  addEventListener(type: 'currententrychange', listener: (event: Event & { navigationType?: string }) => void): void;
  removeEventListener(type: 'currententrychange', listener: (event: Event & { navigationType?: string }) => void): void;
}

/**
 * Сенсор навигации: загрузка документа и переходы внутри SPA.
 *
 * Предпочитает Navigation API (`currententrychange`): его события видны и из
 * изолированного мира контент-скрипта расширения, где подмена
 * `history.pushState` не сработала бы. Запасной путь — обёртки над
 * History API и событие `popstate`.
 */
export class NavigationSensor implements Sensor {
  readonly id = 'navigation';
  readonly produces = ['navigation'] as const;
  private readonly options: NavigationSensorOptions;
  private emit?: TelemetryEmit;
  private trail: string[] = [];
  private current = '';
  private cleanup: (() => void)[] = [];

  constructor(options: NavigationSensorOptions = {}) {
    this.options = options;
  }

  start(emit: TelemetryEmit): void {
    this.emit = emit;
    this.current = normalizeUrl(location.href);
    this.trail = this.options.trail?.slice() ?? this.restore();
    // Перезагрузка страницы не является переходом.
    if (this.trail[this.trail.length - 1] === this.current) this.trail.pop();
    this.persist();
    emit('navigation', { url: this.current, type: 'load', trail: this.trail.slice() });

    // Возврат из bfcache оживляет документ без загрузки и без currententrychange,
    // а просмотр в нём уже завершён: без этого события движок молчал бы до следующего перехода.
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) this.emit?.('navigation', { url: this.current, type: 'traverse', trail: this.trail.slice() });
    };
    addEventListener('pageshow', onShow);
    this.cleanup.push(() => removeEventListener('pageshow', onShow));

    const nav = (globalThis as { navigation?: NavigationLike }).navigation;
    if (nav) {
      const onChange = (event: Event & { navigationType?: string }) => {
        const t = event.navigationType;
        this.changed(t === 'replace' ? 'replace' : t === 'traverse' ? 'traverse' : 'push');
      };
      nav.addEventListener('currententrychange', onChange);
      this.cleanup.push(() => nav.removeEventListener('currententrychange', onChange));
      return;
    }

    for (const method of ['pushState', 'replaceState'] as const) {
      const original = history[method];
      history[method] = (...args: Parameters<History['pushState']>) => {
        original.apply(history, args);
        this.changed(method === 'pushState' ? 'push' : 'replace');
      };
      this.cleanup.push(() => (history[method] = original));
    }
    const onPop = () => this.changed('traverse');
    addEventListener('popstate', onPop);
    this.cleanup.push(() => removeEventListener('popstate', onPop));
  }

  private changed(type: NavType): void {
    const url = normalizeUrl(location.href);
    if (url === this.current) return; // смена фрагмента или состояния без смены страницы
    if (type !== 'replace') {
      this.trail.push(this.current);
      const max = this.options.maxTrail ?? 8;
      if (this.trail.length > max) this.trail.splice(0, this.trail.length - max);
    }
    this.current = url;
    this.persist();
    this.emit?.('navigation', { url, type, trail: this.trail.slice() });
  }

  private get key(): string {
    return this.options.storageKey ?? 'webprefetch.trail';
  }

  private restore(): string[] {
    if (this.options.persist === false) return [];
    try {
      const raw = sessionStorage.getItem(this.key);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  /** В хранилище кладётся история вместе с текущей страницей — для следующего документа. */
  private persist(): void {
    if (this.options.persist === false) return;
    try {
      sessionStorage.setItem(this.key, JSON.stringify([...this.trail, this.current]));
    } catch {
      // Хранилище недоступно (приватный режим, квота) — работаем без предыстории.
    }
  }

  stop(): void {
    for (const fn of this.cleanup) fn();
    this.cleanup = [];
    this.emit = undefined;
  }
}
