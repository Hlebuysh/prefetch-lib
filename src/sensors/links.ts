import type { AbsenceReason, CandidateSource, LinkCandidate, LinkTraits, Sensor, TelemetryEmit } from '../types.ts';
import { normalizeUrl } from '../core/url.ts';
import { linkTraits } from './traits.ts';

const elementIds = new WeakMap<Element, number>();
let nextElementId = 0;

function elementId(anchor: Element): number {
  let id = elementIds.get(anchor);
  if (id === undefined) elementIds.set(anchor, (id = nextElementId++));
  return id;
}

const isWeb = (anchor: HTMLAnchorElement): boolean => anchor.protocol === 'http:' || anchor.protocol === 'https:';

const opensHere = (anchor: HTMLAnchorElement): boolean => !anchor.target || anchor.target === '_self';

/** Ссылка, переход по которой меняет текущую вкладку и допускает предзагрузку. */
function navigable(anchor: HTMLAnchorElement): boolean {
  if (!isWeb(anchor)) return false;
  if (anchor.hasAttribute('download') || anchor.hasAttribute('data-no-prefetch')) return false;
  return opensHere(anchor);
}

const describe = (anchor: HTMLAnchorElement) => ({ url: normalizeUrl(anchor.href), element: elementId(anchor) });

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
  readonly produces = ['link-hover', 'link-press', 'link-click', 'link-open'] as const;
  private stopFn?: () => void;

  start(emit: TelemetryEmit): void {
    let hovered: HTMLAnchorElement | null = null;
    const setHovered = (anchor: HTMLAnchorElement | null) => {
      if (anchor === hovered) return;
      if (hovered) emit('link-hover', { ...describe(hovered), phase: 'leave' });
      hovered = anchor;
      if (anchor) emit('link-hover', { ...describe(anchor), phase: 'enter' });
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
    // Страница может вернуться из bfcache, а курсор к тому времени уже в другом месте.
    const onHide = () => setHovered(null);
    const onFocusIn = (event: FocusEvent) => setHovered(anchorOf(event.target));
    const onFocusOut = () => setHovered(null);
    const onDown = (event: PointerEvent) => {
      const anchor = event.button === 0 ? anchorOf(event.target) : null;
      if (anchor) emit('link-press', describe(anchor));
    };
    const onClick = (event: MouseEvent) => {
      if (event.button > 1 || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
      if (!link) return;
      if (event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey || !opensHere(link)) {
        if (isWeb(link)) emit('link-open', describe(link));
      } else if (navigable(link)) {
        emit('link-click', describe(link));
      }
    };

    const opts = { passive: true, capture: true } as const;
    document.addEventListener('pointerover', onOver, opts);
    document.documentElement.addEventListener('pointerleave', onLeave, opts);
    addEventListener('pagehide', onHide);
    document.addEventListener('focusin', onFocusIn, opts);
    document.addEventListener('focusout', onFocusOut, opts);
    document.addEventListener('pointerdown', onDown, opts);
    document.addEventListener('click', onClick, opts);
    document.addEventListener('auxclick', onClick, opts);
    this.stopFn = () => {
      document.removeEventListener('pointerover', onOver, opts);
      document.documentElement.removeEventListener('pointerleave', onLeave, opts);
      removeEventListener('pagehide', onHide);
      document.removeEventListener('focusin', onFocusIn, opts);
      document.removeEventListener('focusout', onFocusOut, opts);
      document.removeEventListener('pointerdown', onDown, opts);
      document.removeEventListener('click', onClick, opts);
      document.removeEventListener('auxclick', onClick, opts);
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
  /** Измерять место ссылок в структуре страницы. */
  traits?: boolean;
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
  private readonly withTraits: boolean;
  /** До следующего изменения DOM: обход предков на каждом сборе был бы лишним. */
  private traits = new WeakMap<HTMLAnchorElement, LinkTraits>();
  private readonly visible = new Set<HTMLAnchorElement>();
  private intersection?: IntersectionObserver;
  private mutation?: MutationObserver;
  private cache: LinkCandidate[] = [];
  private collected = new Map<number, HTMLAnchorElement>();
  private previous = new Map<number, HTMLAnchorElement>();
  private overflow = false;
  private cacheTs = -Infinity;
  private rescanPending = false;
  private readonly invalidate = (): void => {
    this.cacheTs = -Infinity;
  };

  constructor(options: DomLinkSourceOptions = {}) {
    this.max = options.max ?? 150;
    this.ttlMs = options.ttlMs ?? 400;
    this.withTraits = options.traits ?? false;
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
    this.traits = new WeakMap();
    for (const anchor of this.visible) if (!anchor.isConnected) this.visible.delete(anchor);
    // Повторный observe() уже наблюдаемого элемента ничего не делает.
    for (const anchor of document.querySelectorAll<HTMLAnchorElement>('a[href]')) this.intersection.observe(anchor);
    this.invalidate();
  }

  collect(): LinkCandidate[] {
    const now = Date.now();
    if (now - this.cacheTs < this.ttlMs) return this.cache;
    const out: LinkCandidate[] = [];
    this.previous = this.collected;
    this.collected = new Map();
    this.overflow = false;
    const vw = innerWidth;
    const vh = innerHeight;
    for (const anchor of this.visible) {
      if (out.length >= this.max) {
        this.overflow = true;
        break;
      }
      if (!anchor.isConnected || !navigable(anchor)) continue;
      const r = anchor.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const { url, element } = describe(anchor);
      this.collected.set(element, anchor);
      out.push({
        url,
        element,
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
        inViewport: cx >= 0 && cx <= vw && cy >= 0 && cy <= vh,
        sameOrigin: anchor.origin === location.origin,
        ...(this.withTraits ? { traits: this.traitsOf(anchor) } : {}),
      });
    }
    this.cache = out;
    this.cacheTs = now;
    return out;
  }

  private traitsOf(anchor: HTMLAnchorElement): LinkTraits {
    let traits = this.traits.get(anchor);
    if (!traits) this.traits.set(anchor, (traits = linkTraits(anchor)));
    return traits;
  }

  absence(element: number): AbsenceReason | undefined {
    const anchor = this.previous.get(element);
    if (!anchor || this.collected.has(element)) return undefined;
    if (!anchor.isConnected) return 'removed';
    return this.overflow && this.visible.has(anchor) ? 'limit' : 'hidden';
  }

  stop(): void {
    this.collected.clear();
    this.previous.clear();
    this.intersection?.disconnect();
    this.mutation?.disconnect();
    this.intersection = this.mutation = undefined;
    this.visible.clear();
    removeEventListener('scroll', this.invalidate, { capture: true });
    removeEventListener('resize', this.invalidate);
    this.invalidate();
  }
}
