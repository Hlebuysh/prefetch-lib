import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TraceRecorder, anonymizeView, packTraits, unpackTraits, type RecordedView } from '../src/recording/trace.ts';
import { PrefetchEngine } from '../src/core/engine.ts';
import { ModelRegistry } from '../src/core/registry.ts';
import { RecordingExecutor } from '../src/executors/dom.ts';
import { UtilityPolicy } from '../src/policy/policy.ts';
import { linkTraits } from '../src/sensors/traits.ts';
import type { LinkCandidate, LinkTraits, Predictor } from '../src/types.ts';
import { replayViews } from '../tools/view-replay.ts';
import { parseHtml } from '../tools/html-tree.ts';
import { FakeClock, page } from './helpers.ts';

const traitsOf = (html: string, id: string): LinkTraits => linkTraits(parseHtml(html).elements.find((e) => e.getAttribute('id') === id)!);

test('область страницы: ближайшая, а шапка статьи не считается шапкой сайта', () => {
  const html = `
    <header><a id="logo">Л</a><nav><a id="menu">М</a></nav></header>
    <div role="main"><article><header><h2><a id="title">Т</a></h2></header></article></div>
    <article><footer><a id="author">А</a></footer></article>
    <footer><a id="legal">П</a></footer>`;
  assert.deepEqual(['logo', 'menu', 'title', 'author', 'legal'].map((id) => traitsOf(html, id).area), ['header', 'nav', 'main', 'none', 'footer']);
  assert.deepEqual([traitsOf(html, 'title').heading, traitsOf(html, 'title').article, traitsOf(html, 'logo').heading], [true, true, false]);
});

test('место в списке берётся у ближайшего повторяющегося блока и ограничено', () => {
  const cards = (n: number) => `<div>${Array.from({ length: n }, (_, i) => `<div><p>x</p><div><a id="c${i}"><img src="x"> Товар  ${i} </a></div></div>`).join('')}</div>`;
  const { position, siblings, image, textLength } = traitsOf(cards(5), 'c3');
  assert.deepEqual({ position, siblings, image, textLength }, { position: 3, siblings: 5, image: true, textLength: 7 });
  assert.deepEqual([traitsOf(cards(2), 'c1').siblings, traitsOf(cards(2), 'c1').position], [1, 0]);
  const far = traitsOf(cards(80), 'c60');
  assert.deepEqual([far.position, far.siblings], [30, 30]);
});

test('признаки переживают запись, обезличивание и воспроизведение, текста в записи нет', async () => {
  const first: LinkTraits = { area: 'main', position: 2, siblings: 7, textLength: 41, image: true, heading: false, paragraph: true, table: false, article: true };
  const second: LinkTraits = { ...first, position: 3, heading: true };
  assert.deepEqual(unpackTraits([0, 0, ...packTraits(first)]), first);

  const probe = (seen: (LinkTraits | undefined)[]): Predictor => ({
    id: 'probe',
    predict: ({ candidates }) => {
      if (candidates.length) seen.push(candidates[0].traits);
      return [];
    },
  });
  const clock = new FakeClock();
  clock.advance(1000);
  const views: RecordedView[] = [];
  const recorder = new TraceRecorder({ onRecord: (v) => views.push(v), viewport: () => ({ width: 1000, height: 800 }) });
  let traits = first;
  const live: (LinkTraits | undefined)[] = [];
  const policy = new UtilityPolicy({ thrift: 2 });
  const engine = new PrefetchEngine({
    registry: new ModelRegistry({ predictors: [probe(live)] }),
    policy,
    executor: new RecordingExecutor(),
    clock,
    viewport: () => ({ width: 1000, height: 800 }),
    candidates: recorder.wrap({ collect: (): LinkCandidate[] => [{ url: page('/b'), element: 1, rect: { x: 1, y: 2, width: 30, height: 10 }, inViewport: true, sameOrigin: true, traits }] }),
  });
  recorder.attach(engine);
  await engine.start();
  engine.emit('navigation', { url: page('/a'), type: 'load', trail: [] });
  clock.advance(1000);
  traits = second;
  engine.emit('pointer', { x: 5, y: 5 });
  clock.advance(1000);
  engine.emit('lifecycle', { phase: 'pagehide' });
  engine.stop();

  const stored = await anonymizeView(views[0], 'соль');
  assert.equal(stored.traits!.length, 2);
  assert.equal(stored.layout!.length, 1);
  const repeated: (LinkTraits | undefined)[] = [];
  await replayViews([stored], { registry: new ModelRegistry({ predictors: [probe(repeated)] }), policy });
  assert.deepEqual(repeated, live);
  assert.ok(live.some((t) => t!.position === 2) && live.some((t) => t!.position === 3));
});
