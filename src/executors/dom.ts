import type { Decision, Executor } from '../types.ts';

export interface DomExecutorOptions {
  /**
   * Механизм загрузки: Speculation Rules API, `<link rel="prefetch">` или
   * автоматический выбор по поддержке браузером.
   */
  mode?: 'auto' | 'speculationrules' | 'link';
  document?: Document;
}

/**
 * Исполнитель для браузера.
 *
 * Основной механизм — Speculation Rules API: браузер сам ведёт загрузку,
 * учитывает свои лимиты, энергосбережение и настройки пользователя, а
 * ответ попадает в специальный буфер и гарантированно используется при
 * переходе. Запасной вариант — `<link rel="prefetch">` (ответ попадает в
 * HTTP-кэш и пригодится, только если страница кэшируема).
 *
 * Если политика безопасности страницы (CSP) запрещает встроенные правила,
 * исполнитель замечает это по событию `securitypolicyviolation` и
 * повторяет действия через `<link>`.
 */
export class DomExecutor implements Executor {
  private readonly doc: Document;
  private useRules: boolean;
  private readonly elements = new Set<Element>();
  private readonly preconnected = new Set<string>();
  /** Решения, отправленные через правила: нужны для повтора при блокировке CSP. */
  private viaRules: Decision[] = [];
  private readonly onViolation = (event: SecurityPolicyViolationEvent): void => {
    if (!this.useRules || event.blockedURI !== 'inline' || !event.effectiveDirective.startsWith('script-src')) return;
    this.useRules = false;
    const retry = this.viaRules;
    this.viaRules = [];
    for (const d of retry) this.link('prefetch', d.url);
  };

  constructor(options: DomExecutorOptions = {}) {
    this.doc = options.document ?? document;
    const mode = options.mode ?? 'auto';
    this.useRules = mode === 'speculationrules' || (mode === 'auto' && DomExecutor.supportsSpeculationRules());
    if (this.useRules) this.doc.addEventListener('securitypolicyviolation', this.onViolation);
  }

  static supportsSpeculationRules(): boolean {
    return typeof HTMLScriptElement !== 'undefined' && !!HTMLScriptElement.supports?.('speculationrules');
  }

  /** Используемый сейчас механизм (меняется при блокировке CSP). */
  get mechanism(): 'speculationrules' | 'link' {
    return this.useRules ? 'speculationrules' : 'link';
  }

  execute(decisions: readonly Decision[]): void {
    const rules: Partial<Record<'prefetch' | 'prerender', string[]>> = {};
    for (const d of decisions) {
      if (d.action === 'preconnect') {
        this.preconnect(d.url);
      } else if (this.useRules) {
        (rules[d.action] ??= []).push(d.url);
        this.viaRules.push(d);
      } else {
        this.link('prefetch', d.url);
      }
    }
    const json: Record<string, unknown> = {};
    for (const [action, urls] of Object.entries(rules)) {
      // Решение о моменте загрузки уже принято моделью, поэтому eagerness — immediate.
      json[action] = [{ source: 'list', urls, eagerness: 'immediate' }];
    }
    if (Object.keys(json).length) {
      const script = this.doc.createElement('script');
      script.type = 'speculationrules';
      script.textContent = JSON.stringify(json);
      this.append(script);
    }
  }

  private preconnect(url: string): void {
    const origin = new URL(url).origin;
    if (this.preconnected.has(origin)) return;
    this.preconnected.add(origin);
    this.link('preconnect', origin);
  }

  private link(rel: 'prefetch' | 'preconnect', href: string): void {
    const link = this.doc.createElement('link');
    link.rel = rel;
    link.href = href;
    this.append(link);
  }

  private append(el: Element): void {
    this.elements.add(el);
    (this.doc.head ?? this.doc.documentElement).appendChild(el);
  }

  /** Удаление элементов отменяет незавершённые спекуляции и освобождает лимиты браузера. */
  reset(): void {
    for (const el of this.elements) el.remove();
    this.elements.clear();
    this.preconnected.clear();
    this.viaRules = [];
  }
}

/** Исполнитель-заглушка: ничего не загружает, только запоминает решения (тесты, симуляция). */
export class RecordingExecutor implements Executor {
  readonly executed: Decision[] = [];
  resets = 0;

  execute(decisions: readonly Decision[]): void {
    this.executed.push(...decisions);
  }

  reset(): void {
    this.resets += 1;
  }
}
