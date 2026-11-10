import type { Clock, LinkCandidate, PredictionContext, TelemetryEvent } from '../src/types.ts';
import { TelemetryBus } from '../src/core/telemetry.ts';

/** Управляемые вручную часы: время идёт только через `advance`. */
export class FakeClock implements Clock {
  private t = 0;
  private timers: { at: number; fn: () => void }[] = [];

  now(): number {
    return this.t;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const handle = { at: this.t + ms, fn };
    this.timers.push(handle);
    return handle;
  }

  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer !== handle);
  }

  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.t = Math.max(this.t, due.at);
      due.fn();
    }
    this.t = end;
  }
}

export const SITE = 'https://site.test';
export const page = (path: string): string => `${SITE}${path}`;

export function link(path: string, x: number, y: number, width = 100, height = 20): LinkCandidate {
  return { url: page(path), rect: { x, y, width, height }, inViewport: true, sameOrigin: true };
}

export function context(overrides: Partial<PredictionContext> & { events?: TelemetryEvent[] } = {}): PredictionContext {
  const bus = new TelemetryBus();
  for (const event of overrides.events ?? []) bus.push(event);
  return {
    now: 1000,
    url: page('/'),
    history: [page('/')],
    dwellMs: 1000,
    viewport: { width: 1000, height: 800 },
    candidates: [],
    telemetry: bus,
    ...overrides,
  };
}
