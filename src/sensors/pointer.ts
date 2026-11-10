import type { Sensor, TelemetryEmit } from '../types.ts';

/**
 * Сенсор курсора: прореженные координаты мыши или пера.
 * Частота ограничена `sampleMs`, обработчик пассивный — на отзывчивость
 * страницы сенсор не влияет. Касания не учитываются: у них нет траектории
 * «до нажатия».
 */
export class PointerSensor implements Sensor {
  readonly id = 'pointer';
  readonly produces = ['pointer'] as const;
  private readonly sampleMs: number;
  private stopFn?: () => void;

  constructor(options: { sampleMs?: number } = {}) {
    this.sampleMs = options.sampleMs ?? 40;
  }

  start(emit: TelemetryEmit): void {
    let last = 0;
    const onMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const now = Date.now();
      if (now - last < this.sampleMs) return;
      last = now;
      emit('pointer', { x: event.clientX, y: event.clientY }, now);
    };
    document.addEventListener('pointermove', onMove, { passive: true });
    this.stopFn = () => document.removeEventListener('pointermove', onMove);
  }

  stop(): void {
    this.stopFn?.();
    this.stopFn = undefined;
  }
}

/** Сенсор прокрутки: положение и скорость. Включается, только если есть модель-потребитель. */
export class ScrollSensor implements Sensor {
  readonly id = 'scroll';
  readonly produces = ['scroll'] as const;
  private readonly sampleMs: number;
  private stopFn?: () => void;

  constructor(options: { sampleMs?: number } = {}) {
    this.sampleMs = options.sampleMs ?? 100;
  }

  start(emit: TelemetryEmit): void {
    let lastTs = Date.now();
    let lastY = scrollY;
    const onScroll = () => {
      const now = Date.now();
      const dt = now - lastTs;
      if (dt < this.sampleMs) return;
      emit('scroll', { y: scrollY, velocity: ((scrollY - lastY) / dt) * 1000 }, now);
      lastTs = now;
      lastY = scrollY;
    };
    addEventListener('scroll', onScroll, { passive: true });
    this.stopFn = () => removeEventListener('scroll', onScroll);
  }

  stop(): void {
    this.stopFn?.();
    this.stopFn = undefined;
  }
}

/** Сенсор жизненного цикла документа: видимость вкладки и уход со страницы. */
export class LifecycleSensor implements Sensor {
  readonly id = 'lifecycle';
  readonly produces = ['lifecycle'] as const;
  private stopFn?: () => void;

  start(emit: TelemetryEmit): void {
    const onVisibility = () => emit('lifecycle', { phase: document.visibilityState === 'visible' ? 'visible' : 'hidden' });
    const onHide = () => emit('lifecycle', { phase: 'pagehide' });
    document.addEventListener('visibilitychange', onVisibility);
    addEventListener('pagehide', onHide);
    this.stopFn = () => {
      document.removeEventListener('visibilitychange', onVisibility);
      removeEventListener('pagehide', onHide);
    };
  }

  stop(): void {
    this.stopFn?.();
    this.stopFn = undefined;
  }
}
