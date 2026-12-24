import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PrefetchEngine } from '../src/core/engine.ts';
import { ModelRegistry } from '../src/core/registry.ts';
import { seededRandom } from '../src/ml/math.ts';
import { RecordingExecutor } from '../src/executors/dom.ts';
import { UtilityPolicy } from '../src/policy/policy.ts';
import { HoverHeuristicPredictor } from '../src/predictors/hover.ts';
import { MarkovPredictor } from '../src/predictors/markov.ts';
import { createLinkGeometryPredictor } from '../src/predictors/link-geometry.ts';
import { createPointerPredictor } from '../src/predictors/pointer.ts';
import { TraceRecorder, anonymizeView, type RecordedView, type ViewResult } from '../src/recording/trace.ts';
import type { LinkCandidate } from '../src/types.ts';
import { DocumentPlayer, addressBook, replayViews } from '../tools/view-replay.ts';
import { FakeClock, page } from './helpers.ts';

const A = page('/a');
const B = page('/b');
const C = page('/c');
const D = page('/d');

const registry = () => new ModelRegistry({ predictors: [new MarkovPredictor({ order: 2 }), createLinkGeometryPredictor(), createPointerPredictor(), new HoverHeuristicPredictor()] });
const policy = () => new UtilityPolicy({ thrift: 2 });

async function record(actions: (s: ReturnType<typeof scene>) => void) {
  const s = scene();
  await s.engine.start();
  actions(s);
  s.engine.stop();
  return s;
}

function scene() {
  const clock = new FakeClock();
  clock.advance(1000);
  const views: RecordedView[] = [];
  const results: [number, ViewResult][] = [];
  const state = {
    scroll: [0, 0] as [number, number],
    viewport: { width: 1000, height: 800 },
    env: { saveData: false, visible: true, downlinkMbps: 10 },
    /** Координаты вьюпорта; `pinned` — закреплённая шапка. */
    links: [
      { url: D, element: 1, x: 10, y: 5, pinned: true },
      { url: B, element: 2, x: 100, y: 250 },
      { url: C, element: 3, x: 100, y: 500 },
      { url: B, element: 4, x: 600, y: 700 },
    ] as { url: string; element: number; x: number; y: number; pinned?: boolean }[],
  };
  const recorder = new TraceRecorder({
    onRecord: (v) => views.push(v),
    onResult: (_doc, seq, result) => results.push([seq, result]),
    scroll: () => state.scroll,
    viewport: () => state.viewport,
    environment: () => state.env,
  });
  const engine = new PrefetchEngine({
    registry: registry(),
    policy: policy(),
    executor: new RecordingExecutor(),
    candidates: recorder.wrap({
      absence: (element) => (element === 3 ? 'removed' : 'hidden'),
      collect: (): LinkCandidate[] =>
        state.links.map(({ url, element, x, y, pinned }) => {
          const top = pinned ? y : y - state.scroll[1];
          return { url, element, rect: { x, y: top, width: 100, height: 20 }, inViewport: top + 10 >= 0 && top + 10 <= state.viewport.height, sameOrigin: true };
        }),
    }),
    environment: () => state.env,
    viewport: () => state.viewport,
    clock,
    random: seededRandom(7),
  });
  recorder.attach(engine);
  const move = (x0: number, y0: number, x1: number, y1: number, n = 8) => {
    for (let i = 0; i <= n; i++) {
      clock.advance(40);
      engine.emit('pointer', { x: Math.round(x0 + ((x1 - x0) * i) / n), y: Math.round(y0 + ((y1 - y0) * i) / n) });
    }
  };
  return { clock, engine, views, results, state, move };
}

/** Прокрутка, закреплённая шапка, смена сети, клик без перехода, SPA-переход с задержкой, возврат. */
function session({ clock, engine, state, move }: ReturnType<typeof scene>): void {
  engine.emit('navigation', { url: A, type: 'load', trail: [page('/start')] });
  move(800, 700, 150, 260);
  engine.emit('link-hover', { url: B, phase: 'enter', element: 2 });
  clock.advance(350);
  state.scroll = [0, 120];
  engine.emit('scroll', { y: 120, velocity: 0 });
  clock.advance(200);
  state.scroll = [0, 160];
  engine.emit('scroll', { y: 160, velocity: 0 });
  engine.emit('link-hover', { url: B, phase: 'leave', element: 2 });
  clock.advance(130);
  state.env = { ...state.env, downlinkMbps: 0.7 };
  move(150, 100, 150, 350);
  engine.emit('link-open', { url: D, element: 1 });
  engine.emit('link-hover', { url: C, phase: 'enter', element: 3 });
  clock.advance(420);
  engine.emit('link-press', { url: C, element: 3 });
  clock.advance(60);
  engine.emit('link-click', { url: C, element: 3 });
  clock.advance(700);
  engine.emit('pointer', { x: 152, y: 350 }); // между кликом и переоткрытием
  engine.emit('link-press', { url: B, element: 2 });
  clock.advance(900);

  state.env = { ...state.env, downlinkMbps: 10 };
  engine.emit('link-click', { url: B, element: 2 });
  clock.advance(80);
  engine.emit('pointer', { x: 150, y: 100 });
  clock.advance(120);
  engine.emit('navigation', { url: B, type: 'push', trail: [page('/start'), A] });
  clock.advance(300);
  state.links = state.links.filter((l) => l.element !== 3).map((l) => (l.element === 2 ? { ...l, url: A } : l));
  move(150, 100, 60, 15);
  engine.emit('link-hover', { url: D, phase: 'enter', element: 1 });
  clock.advance(500);
  engine.emit('navigation', { url: D, type: 'replace', trail: [page('/start'), A] });
  clock.advance(400);
  engine.emit('lifecycle', { phase: 'hidden' });
  engine.emit('lifecycle', { phase: 'pagehide' });
}

const decided = (views: readonly RecordedView[]) =>
  views.map((v) => v.decisions.map(([t, link, action, probability]) => ({ t, url: v.links[link].url, action, probability })));

test('запись → JSON → воспроизведение по тактам даёт те же решения', async () => {
  const { views } = await record(session);
  assert.equal(views.length, 4);
  const expected = decided(views);
  assert.ok(expected.flat().length >= 4, JSON.stringify(expected));
  const restored = JSON.parse(JSON.stringify(views)) as RecordedView[];
  assert.deepEqual(await replayViews(restored, { registry: registry(), policy: policy(), random: seededRandom(7) }), expected);

  // Сверка чувствительна к данным: без смены условий и геометрии решения другие.
  const broken = restored.map((v) => ({ ...v, conditions: [], layout: v.layout!.slice(0, 2) }));
  assert.notDeepEqual(await replayViews(broken, { registry: registry(), policy: policy(), random: seededRandom(7) }), expected);
});

test('воспроизведение обезличенной записи: те же моменты и вероятности', async () => {
  const { views } = await record(session);
  const hidden = await Promise.all(views.map((v) => anonymizeView(v, 'соль')));
  const strip = (rows: { t: number; action: string; probability: number }[][]) => rows.map((r) => r.map(({ t, action, probability }) => [t, action, probability]));
  const replayed = await replayViews(hidden, { registry: registry(), policy: policy(), random: seededRandom(7) });
  assert.deepEqual(strip(replayed), strip(decided(views)));
  assert.ok(!JSON.stringify(hidden).includes('site.test'));
});

test('формат v2: цепочка просмотров, исходы и результат клика', async () => {
  const { views, results } = await record(session);
  assert.deepEqual(views.map((v) => [v.seq, v.cause, v.outcome.kind]), [
    [0, 'load', 'click'],
    [1, 'reopen', 'click'],
    [2, 'push', 'navigation'],
    [3, 'replace', 'unknown'],
  ]);
  assert.equal(new Set(views.map((v) => v.doc)).size, 1);
  assert.deepEqual(results, [[0, 'stayed'], [1, 'spa']]);
  assert.equal(views[1].start - (views[0].start + views[0].outcome.t), 1000);
  assert.deepEqual(views[1].steps.slice(0, 2).map((s) => [s[0], s[1]]), [['p', -300], ['d', -300]]);
  assert.ok(views[0].steps.some((s) => s[0] === 'o'));
  assert.deepEqual(views[3].steps.map((s) => s[0]), ['l', 'l']);
});

test('формат v2: ссылки с одним адресом, закреплённые, пропавшие и сменившие адрес', async () => {
  const { views } = await record(session);
  const [first, , spa] = views;
  const url = (v: RecordedView, element: number) => v.links[v.elements![element]].url;
  assert.equal(first.elements!.filter((_, i) => url(first, i) === B).length, 2);

  const moved = first.layout!.slice(4);
  assert.deepEqual(moved.map((m) => [url(first, m[1]), ...m.slice(2)]), [[D, 10, 5, 100, 20, 1]]); // при прокрутке пишется только шапка, один раз

  const gone = spa.layout!.filter((e) => e.length === 3);
  assert.deepEqual(gone.map((e) => [url(spa, e[1]), e[2]]), [[B, 'renamed'], [C, 'removed']]);
  assert.ok(spa.elements!.some((_, i) => url(spa, i) === A));
});

test('лишнее событие записи не меняет такты движка', async () => {
  const run = async (extra: boolean) => {
    const { views } = await record(({ clock, engine }) => {
      engine.emit('navigation', { url: A, type: 'load', trail: [] });
      clock.advance(5000);
      if (extra) engine.emit('link-open', { url: B });
      clock.advance(1000);
      engine.emit('lifecycle', { phase: 'pagehide' });
    });
    return views[0].rounds!.map(([t]) => t);
  };
  assert.deepEqual(await run(true), await run(false));
});

test('просмотры двух вкладок вперемешку не мешают друг другу', async () => {
  const one = (await record(session)).views;
  const two = (await record(session)).views;
  const mixed = one.flatMap((v, i) => [v, two[i]]);
  const options = { registry: registry(), policy: policy(), random: seededRandom(7), learnLocally: false };
  const replayed = await replayViews(mixed, options);
  assert.deepEqual(replayed[0], replayed[1]);
  assert.ok(replayed[2].length > 0); // reopen: таймер переоткрытия живёт в движке своей вкладки
  for (let i = 0; i < mixed.length; i += 2) assert.deepEqual(replayed[i], replayed[i + 1]);
});

test('потерянная запись: просмотр воспроизводится и помечен как неточный', async () => {
  const { views } = await record(session);
  const player = new DocumentPlayer(addressBook(views), { registry: registry(), policy: policy(), random: seededRandom(7) });
  const pressed: RecordedView = {
    ...views[1],
    steps: views[1].steps.map((s) => (s[1] < 0 ? ([s[0], 1, ...s.slice(2)] as unknown as typeof s) : s)),
    rounds: views[1].rounds!.filter(([t]) => t > 0),
    before: [0, 0],
  };
  const { decisions, exact } = await player.play(pressed);
  assert.equal(exact, false);
  assert.ok(decisions.length > 0);
  assert.equal((await player.play(views[2])).exact, true);
});

test('такт в миллисекунду открытия просмотра остаётся до него', async () => {
  const { views } = await record(({ clock, engine }) => {
    engine.emit('navigation', { url: A, type: 'load', trail: [] });
    engine.emit('link-hover', { url: B, phase: 'enter' });
    engine.emit('link-click', { url: B });
    clock.advance(950);
    engine.emit('link-hover', { url: C, phase: 'enter' });
    clock.advance(50); // переоткрытие
    engine.tick();
    clock.advance(400);
    engine.emit('lifecycle', { phase: 'pagehide' });
  });
  const [, again] = views;
  const [, roundsBefore] = again.before!;
  assert.ok(roundsBefore > 0 && again.rounds!.length > roundsBefore);
  const shifted = { ...again, rounds: again.rounds!.map(([t, n], i): [number, number] => [i < roundsBefore ? 0 : t, n]) };
  const options = () => ({ registry: registry(), policy: policy(), random: seededRandom(7) });
  assert.deepEqual((await replayViews([views[0], shifted], options()))[1], decided([again])[0]);
});
