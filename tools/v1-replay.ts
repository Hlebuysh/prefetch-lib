// Воспроизведение записей формата v1. В них нет ни тактов, ни границ просмотров,
// поэтому такты моделируются таймером движка, а продолжение документа угадывается
// по цепочке истории. Правила перенесены из стенда этапа 4 (replay.mjs) без
// изменений: результаты сверяются с ним решение в решение.

import { MarkovPredictor, PrefetchEngine, seededRandom, type Clock, type LinkCandidate, type ModelRegistry, type Policy, type RecordedView, type TelemetryBus } from '../src/index.ts';
import type { StoredTrace } from '../extension/src/traces.ts';
import { syntheticUrl } from './own-traces.ts';
import type { ReplayedDecision } from './view-replay.ts';

export interface V1ReplayOptions {
  registry: ModelRegistry;
  policy: Policy;
  seed: number;
  /** Своё зерно на каждый просмотр: различие в одном просмотре не сдвигает случайность остальных. */
  seedPerView: boolean;
  /** Наибольший разрыв, при котором просмотр после клика считается продолжением того же документа. */
  contextMs: number;
  /** Задержка переоткрытия просмотра после клика без перехода. */
  reopenMs: number;
}

/** Состояние движка, которое в браузере живёт дольше просмотра, а здесь переносится вручную. */
interface EngineInternals {
  telemetry: TelemetryBus;
  lastPress?: unknown;
  started: boolean;
  view?: unknown;
  reopenTimer: unknown;
  lastActivityTs: number;
  timer: unknown;
  schedule(): void;
  openView(url: string, history: string[], ts: number, cause: string): void;
  resolve(url: string | null, ts: number): void;
}

/** Документ переживает несколько просмотров, поэтому события и последнее нажатие у них общие. */
interface DocumentMemory {
  telemetry: TelemetryBus;
  lastPress: unknown;
}

interface Past {
  loaded: boolean;
  chain: string[];
  end: number;
  scroll: number;
  memory: DocumentMemory;
}

const LOOKBACK = 59;
const FULL_CHAIN = 9;
const SAME_DOCUMENT_MS = 60;
const MAX_LINKS = 150;

/** Предыдущий просмотр вкладки: его цепочка истории продолжается цепочкой этого. `fresh` — сколько страниц добавилось. */
function findPrevious(past: readonly Past[], chain: readonly string[]): { previous: Past | null; fresh: number } {
  const oldest = Math.max(0, past.length - LOOKBACK);
  for (let i = past.length - 1; i >= oldest; i--) {
    const p = past[i];
    for (let k = 0; k < chain.length; k++) {
      const head = chain.slice(0, chain.length - k);
      const tail = p.chain.slice(-head.length);
      const matches = tail.length === head.length && tail.every((x, j) => x === head[j]);
      if (matches && (head.length > 1 || p.chain.length === 1 || chain.length === FULL_CHAIN)) return { previous: p, fresh: k };
    }
  }
  return { previous: null, fresh: chain.length - 1 };
}

class SimulatedClock implements Clock {
  private t: number;
  private id = 0;
  private queue: { id: number; at: number; fn: () => void }[] = [];
  constructor(t: number) {
    this.t = t;
  }
  now(): number {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    this.queue.push({ id: ++this.id, at: this.t + ms, fn });
    return this.id;
  }
  clearTimeout(handle: unknown): void {
    this.queue = this.queue.filter((x) => x.id !== handle);
  }
  runUntil(until: number): void {
    for (;;) {
      this.queue.sort((a, b) => a.at - b.at || a.id - b.id);
      if (!this.queue.length || this.queue[0].at > until) break;
      const next = this.queue.shift()!;
      this.t = Math.max(this.t, next.at);
      next.fn();
    }
    this.t = Math.max(this.t, until);
  }
}

function visibleLinks(view: RecordedView, urls: readonly string[], scroll: number): LinkCandidate[] {
  const [vw, vh] = view.viewport;
  const out: LinkCandidate[] = [];
  for (const [i, link] of view.links.entries()) {
    if (!link.rect) continue;
    const [x, top, width, height] = link.rect;
    const y = top - scroll;
    if (x + width < 0 || x > vw || y + height < 0 || y > vh) continue;
    const cx = x + width / 2;
    const cy = y + height / 2;
    out.push({ url: urls[i], rect: { x, y, width, height }, inViewport: cx >= 0 && cx <= vw && cy >= 0 && cy <= vh, sameOrigin: link.sameOrigin });
    if (out.length >= MAX_LINKS) break;
  }
  return out;
}

/** Просмотры должны идти по времени начала. Результат — решения в том же порядке. */
export function replayV1(views: readonly StoredTrace[], options: V1ReplayOptions): ReplayedDecision[][] {
  const { registry, policy, seed } = options;
  const origins = new Map<string, string>();
  for (const v of views) {
    origins.set(v.url, v.origin!);
    for (const l of v.links) origins.set(l.url, l.origin!);
  }
  const markov = registry.get('markov');
  let random = seededRandom(seed);
  const past: Past[] = [];

  return views.map((view, index) => {
    if (options.seedPerView) random = seededRandom(seed * 1e6 + index);
    const address = (hash: string): string => syntheticUrl(hash, origins.get(hash) ?? view.origin!);
    const page = address(view.url);
    const trail = view.trail.map(address);
    const chain = [...view.trail, view.url];
    const urls = view.links.map((l) => syntheticUrl(l.url, l.origin!));

    const { previous, fresh } = findPrevious(past, chain);
    const gap = previous ? Math.abs(previous.end - view.start) : Infinity;
    const continued = previous && (gap < SAME_DOCUMENT_MS || (gap < options.contextMs && fresh > 0 && !previous.loaded)) ? previous : null;
    const reopened = continued !== null && fresh === 0;

    let scroll = continued?.scroll ?? 0;
    const clock = new SimulatedClock(view.start);
    const engine = new PrefetchEngine({
      registry,
      policy,
      executor: { execute() {}, reset() {} },
      candidates: { collect: () => visibleLinks(view, urls, scroll) },
      environment: () => ({ ...view.env! }),
      viewport: () => ({ width: view.viewport[0], height: view.viewport[1] }),
      clock,
      random,
      dryRun: true,
    });
    const internals = engine as unknown as EngineInternals;
    const decisions: ReplayedDecision[] = [];
    engine.on('round', (report) => {
      for (const d of report.decisions) decisions.push({ t: report.ts - view.start, url: d.url, action: d.action, probability: d.probability });
    });
    if (continued) {
      internals.telemetry = continued.memory.telemetry;
      internals.lastPress = continued.memory.lastPress;
    }
    const memory: DocumentMemory = continued?.memory ?? { telemetry: internals.telemetry, lastPress: undefined };
    internals.started = true;

    if (reopened) {
      const history = [...trail, page];
      const open = (): void => internals.openView(page, history, clock.now(), 'reopen');
      if (options.reopenMs) {
        internals.view = { url: page, history, startTs: clock.now(), resolved: true, ledger: new Map() };
        internals.reopenTimer = clock.setTimeout(open, options.reopenMs);
      } else {
        open();
      }
      internals.lastActivityTs = clock.now();
      internals.schedule();
    } else {
      // Страницы без записи (пустые просмотры в v1 не сохранялись) видны только в цепочке истории.
      if (markov instanceof MarkovPredictor) {
        for (let k = fresh; k >= 2; k--) {
          const known = chain.slice(0, chain.length - k + 1).map(address);
          markov.learnTransition(known.slice(0, -1), known[known.length - 1]);
        }
      }
      engine.emit('navigation', { url: page, type: fresh === 0 ? 'traverse' : 'load', trail });
    }

    for (const step of view.steps) {
      const at = view.start + step[1];
      clock.runUntil(at);
      switch (step[0]) {
        case 's':
          scroll = step[2];
          engine.emit('scroll', { y: step[2], velocity: 0 }, at);
          break;
        case 'p':
          engine.emit('pointer', { x: step[2], y: step[3] - scroll }, at);
          break;
        case 'h':
          engine.emit('link-hover', { url: urls[step[2]], phase: step[3] ? 'enter' : 'leave' }, at);
          break;
        case 'd':
          engine.emit('link-press', { url: urls[step[2]] }, at);
          break;
      }
    }

    const end = view.start + view.outcome.t;
    clock.runUntil(end);
    const { url, link } = view.outcome;
    internals.resolve(url === null ? null : link >= 0 ? urls[link] : address(url), end);
    clock.clearTimeout(internals.timer);
    memory.lastPress = internals.lastPress;
    past.push({ loaded: view.load !== undefined, chain, end, scroll, memory });
    return decisions;
  });
}
