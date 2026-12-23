// Точное воспроизведение записей формата v2: движок получает те же события и
// делает такты в те же моменты, что и в браузере. В отличие от cursor-replay,
// такты не моделируются таймером, поэтому решения можно сверять с записанными.

import { PrefetchEngine, RecordingExecutor, type Clock, type LinkCandidate, type ModelRegistry, type Policy, type RecordedView } from '../src/index.ts';
import { syntheticUrl } from './own-traces.ts';

export interface ReplayedDecision {
  t: number;
  url: string;
  action: string;
  probability: number;
}

export interface ViewReplayOptions {
  registry: ModelRegistry;
  policy: Policy;
  random?: () => number;
  learnLocally?: boolean;
}

/** Часы стоят на месте; таймер переоткрытия просмотра срабатывает по записи, а не по расчёту. */
class RecordedClock implements Clock {
  private t = 0;
  private timers = new Set<() => void>();
  now(): number {
    return this.t;
  }
  set(t: number): void {
    this.t = t;
  }
  setTimeout(fn: () => void): unknown {
    this.timers.add(fn);
    return fn;
  }
  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as () => void);
  }
  fire(): void {
    const due = [...this.timers];
    this.timers.clear();
    for (const fn of due) fn();
  }
}

/** Адреса записей в общем пространстве: синтетические для обезличенных, исходные для открытых. */
export function addressBook(views: readonly RecordedView[]): (address: string) => string {
  const known = new Map<string, string>();
  for (const v of views) {
    if (v.origin === undefined) continue;
    known.set(v.url, syntheticUrl(v.url, v.origin));
    for (const l of v.links) known.set(l.url, syntheticUrl(l.url, l.origin ?? v.origin));
  }
  return (address) => known.get(address) ?? (address.includes('://') ? address : `https://unknown.test/${address}`);
}

/** Воспроизвести просмотры; результат — решения каждого просмотра в порядке `views`. */
export async function replayViews(views: readonly RecordedView[], options: ViewReplayOptions): Promise<ReplayedDecision[][]> {
  const address = addressBook(views);
  const results: ReplayedDecision[][] = [];
  let session: { engine: PrefetchEngine; clock: RecordedClock; scene: Scene; doc?: string; seq: number } | null = null;

  for (const view of views) {
    if (view.v !== 2 || !view.rounds) throw new Error('воспроизведение по тактам возможно только для записей версии 2');
    if (!session || session.doc !== view.doc || session.seq + 1 !== view.seq) {
      session?.engine.stop();
      const clock = new RecordedClock();
      const scene = new Scene(address);
      const engine = new PrefetchEngine({
        registry: options.registry,
        policy: options.policy,
        executor: new RecordingExecutor(),
        candidates: scene,
        environment: () => scene.environment(),
        viewport: () => scene.viewport(),
        clock,
        random: options.random,
        learnLocally: options.learnLocally,
        dryRun: true,
        autoTick: false,
      });
      await engine.start();
      session = { engine, clock, scene, doc: view.doc, seq: view.seq! };
    }
    session.seq = view.seq!;
    const { engine, clock, scene } = session;
    scene.reset(view);

    let next = 0;
    let opened = false;
    const open = (): void => {
      if (opened) return;
      opened = true;
      clock.set(view.start);
      if (view.cause === 'reopen') clock.fire();
      else engine.emit('navigation', { url: address(view.url), type: view.cause ?? 'load', trail: view.trail.map(address) }, view.start);
    };
    const emitUntil = (count: number): void => {
      for (; next < count; next++) {
        const step = view.steps[next];
        if (step[1] >= 0) open();
        const ts = view.start + step[1];
        clock.set(ts);
        emit(engine, view, step, ts, scene, address);
      }
    };

    const decisions: ReplayedDecision[] = [];
    for (const [t, count] of view.rounds) {
      emitUntil(count);
      if (t >= 0) open();
      clock.set(view.start + t);
      scene.moveTo(t);
      for (const d of engine.tick()?.decisions ?? []) {
        decisions.push({ t, url: d.url, action: d.action, probability: Math.round(d.probability * 1000) / 1000 });
      }
    }
    open();
    emitUntil(view.steps.length);
    results.push(decisions);
  }
  session?.engine.stop();
  return results;
}

function emit(engine: PrefetchEngine, view: RecordedView, step: RecordedView['steps'][number], ts: number, scene: Scene, address: (a: string) => string): void {
  switch (step[0]) {
    case 'p': {
      const [sx, sy] = scene.offsetAt(step[1]);
      engine.emit('pointer', { x: step[2] - sx, y: step[3] - sy }, ts);
      break;
    }
    case 's':
      engine.emit('scroll', { y: step[2], velocity: 0 }, ts); // скорость не записывается: модели её не используют
      break;
    case 'h':
      engine.emit('link-hover', { url: address(view.links[step[2]].url), phase: step[3] ? 'enter' : 'leave' }, ts);
      break;
    case 'd':
      engine.emit('link-press', { url: address(view.links[step[2]].url) }, ts);
      break;
    case 'c':
      engine.emit('link-click', { url: address(view.links[step[2]].url) }, ts);
      break;
    case 'l':
      engine.emit('lifecycle', { phase: step[2] }, ts);
      break;
  }
}

/** Состояние страницы на момент такта: ссылки, прокрутка, условия. */
class Scene {
  private readonly address: (a: string) => string;
  private view!: RecordedView;
  private t = 0;
  private cursor = 0;
  private readonly present = new Map<number, { x: number; y: number; width: number; height: number; fixed: number }>();

  constructor(address: (a: string) => string) {
    this.address = address;
  }

  reset(view: RecordedView): void {
    this.view = view;
    this.t = -Infinity;
    this.cursor = 0;
    this.present.clear();
  }

  moveTo(t: number): void {
    this.t = t;
    const layout = this.view.layout ?? [];
    for (; this.cursor < layout.length && layout[this.cursor][0] <= t; this.cursor++) {
      const entry = layout[this.cursor];
      if (entry.length === 3) this.present.delete(entry[1]);
      else this.present.set(entry[1], { x: entry[2], y: entry[3], width: entry[4], height: entry[5], fixed: entry[6] });
    }
  }

  offsetAt(t: number): [number, number] {
    const last = (this.view.offsets ?? []).findLast((o) => o[0] <= t);
    return last ? [last[1], last[2]] : [0, 0];
  }

  private conditions() {
    return (this.view.conditions ?? []).findLast((c) => c.t <= this.t) ?? this.view;
  }

  viewport(): { width: number; height: number } {
    const [width, height] = this.conditions().viewport;
    return { width, height };
  }

  environment() {
    return this.conditions().env ?? { saveData: false, visible: true };
  }

  collect(): LinkCandidate[] {
    const [sx, sy] = this.offsetAt(this.t);
    const { width: vw, height: vh } = this.viewport();
    return [...this.present].map(([element, r]) => {
      const link = this.view.links[this.view.elements![element]];
      const x = r.fixed ? r.x : r.x - sx;
      const y = r.fixed ? r.y : r.y - sy;
      const cx = x + r.width / 2;
      const cy = y + r.height / 2;
      return {
        url: this.address(link.url),
        rect: { x, y, width: r.width, height: r.height },
        inViewport: cx >= 0 && cx <= vw && cy >= 0 && cy <= vh,
        sameOrigin: link.sameOrigin,
      };
    });
  }
}
