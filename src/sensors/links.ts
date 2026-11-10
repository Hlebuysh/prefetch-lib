import type { CandidateSource, LinkCandidate, Sensor, TelemetryEmit } from '../types.ts';
import { normalizeUrl } from '../core/url.ts';

/** Ссылка, переход по которой меняет текущую вкладку и допускает предзагрузку. */
function navigable(anchor: HTMLAnchorElement): boolean {
  if (anchor.protocol !== 'http:' && anchor.protocol !== 'https:') return false;
  if (anchor.hasAttribute('download') || anchor.hasAttribute('data-no-prefetch')) return false;
  return !anchor.target || anchor.target === '_self';
}

function anchorOf(target: EventTarget | null): HTMLAnchorElement | null {
  const anchor = target instanceof Element ? target.closest<HTMLAnchorElement>('a[href]') : null;
  return anchor && navigable(anchor) ? anchor : null;
}

/**
 * Сенсор взаимодействия со ссылками: наведение (мышью или фокусом),
 * нажатие и клик. Один делегированный обработчик на документ, поэтому
 * динамически добавленные ссылки учитываются автоматически.
 */
export class LinkInteractionSensor implements Sensor {
  readonly id = 'link-interaction';
  readonly produces = ['link-hover', 'link-press', 'link-click'] as const;
  private stopFn?: () => void;

  start(emit: TelemetryEmit): void {
    let hovered: HTMLAnchorElement | null = null;
    const setHovered = (anchor: HTMLAnchorElement | null) => {
      if (anchor === hovered) return;
      if (hovered) emit('link-hover', { url: normalizeUrl(hovered.href), phase: 'leave' });
      hovered = anchor;
      if (anchor) emit('link-hover', { url: normalizeUrl(anchor.href), phase: 'enter' });
    };

    const onOver = (event: PointerEvent) => {
      if (event.pointerType !== 'touch') setHovered(anchorOf(event.target));
    };
    // pointerleave не всплывает, но на фазе перехвата слушатель корня получает и события
    // потомков; реагируем только на уход курсора из самого документа, иначе переход
    // между вложенными элементами одной ссылки сбрасывал бы время наведения.
    const onLeave = (event: PointerEvent) => {
      if (event.target === document.documentElement) setHovered(null);
    };
    const onFocusIn = (event: FocusEvent) => setHovered(anchorOf(event.target));
    const onFocusOut = () => setHovered(null);
    const onDown = (event: PointerEvent) => {
      const anchor = event.button === 0 ? anchorOf(event.target) : null;
      if (anchor) emit('link-press', { url: normalizeUrl(anchor.href) });
    };
    const onClick = (event: MouseEvent) => {
      // Клик с модификатором открывает ссылку в новой вкладке — текущая страница остаётся.
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const anchor = anchorOf(event.target);
      if (anchor) emit('link-click', { url: normalizeUrl(anchor.href) });
    };

    const opts = { passive: true, capture: true } as const;
    document.addEventListener('pointerover', onOver, opts);
    document.documentElement.addEventListener('pointerleave', onLeave, opts);
    document.addEventListener('focusin', onFocusIn, opts);
    document.addEventListener('focusout', onFocusOut, opts);
    document.addEventListener('pointerdown', onDown, opts);
    document.addEventListener('click', onClick, opts);
    this.stopFn = () => {
      document.removeEventListener('pointerover', onOver, opts);
      document.documentElement.removeEventListener('pointerleave', onLeave, opts);
      document.removeEventListener('focusin', onFocusIn, opts);
      document.removeEventListener('focusout', onFocusOut, opts);
      document.removeEventListener('pointerdown', onDown, opts);
      document.removeEventListener('click', onClick, opts);
    };
  }

  stop(): void {
    this.stopFn?.();
    this.stopFn = undefined;
  }
}

export interface DomLinkSourceOptions {
  /** Максимум ссылок, измеряемых за один сбор. */
  max?: number;
  /** Сколько миллисекунд можно переиспользовать измеренную геометрию. */
  ttlMs?: number;
}

/**
 * Поставщик кандидатов из DOM: видимые во вьюпорте ссылки с геометрией.
 *
 * Видимость отслеживает IntersectionObserver, появление новых ссылок —
 * MutationObserver. Измерение прямоугольников (чтение layout) кэшируется и
 * сбрасывается при прокрутке, изменении размера окна или DOM.
 */
export class DomLinkSource implements CandidateSource {
  private readonly max: number;
  private readonly ttlMs: number;
  private readonly visible = new Set<HTMLAnchorElement>();
  private intersection?: IntersectionObserver;
  private mutation?: MutationObserver;
  private cache: LinkCandidate[] = [];
  private cacheTs = -Infinity;
  private rescanPending = false;
  private readonly invalidate = (): void => {
    this.cacheTs = -Infinity;
  };

  constructor(options: DomLinkSourceOptions = {}) {
    this.max = options.max ?? 150;
    this.ttlMs = options.ttlMs ?? 400;
  }

  start(): void {
    this.intersection = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const anchor = entry.target as HTMLAnchorElement;
        if (entry.isIntersecting) this.visible.add(anchor);
        else this.visible.delete(anchor);
      }
      this.invalidate();
    });
    this.scan();
    this.mutation = new MutationObserver(() => {
      if (this.rescanPending) return;
      this.rescanPending = true;
      setTimeout(() => {
        this.rescanPending = false;
        this.scan();
      }, 300);
    });
    this.mutation.observe(document.documentElement, { childList: true, subtree: true });
    addEventListener('scroll', this.invalidate, { passive: true, capture: true });
    addEventListener('resize', this.invalidate, { passive: true });
  }

  private scan(): void {
    if (!this.intersection) return;
    for (const anchor of this.visible) if (!anchor.isConnected) this.visible.delete(anchor);
    // Повторный observe() уже наблюдаемого элемента ничего не делает.
    for (const anchor of document.querySelectorAll<HTMLAnchorElement>('a[href]')) this.intersection.observe(anchor);
    this.invalidate();
  }

  collect(): LinkCandidate[] {
    const now = Date.now();
    if (now - this.cacheTs < this.ttlMs) return this.cache;
    const out: LinkCandidate[] = [];
    const vw = innerWidth;
    const vh = innerHeight;
    for (const anchor of this.visible) {
      if (out.length >= this.max) break;
      if (!anchor.isConnected || !navigable(anchor)) continue;
      const r = anchor.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      out.push({
        url: normalizeUrl(anchor.href),
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
        inViewport: cx >= 0 && cx <= vw && cy >= 0 && cy <= vh,
        sameOrigin: anchor.origin === location.origin,
      });
    }
    this.cache = out;
    this.cacheTs = now;
    return out;
  }

  stop(): void {
    this.intersection?.disconnect();
    this.mutation?.disconnect();
    this.intersection = this.mutation = undefined;
    this.visible.clear();
    removeEventListener('scroll', this.invalidate, { capture: true });
    removeEventListener('resize', this.invalidate);
    this.invalidate();
  }
}
