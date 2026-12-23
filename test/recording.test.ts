import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PrefetchEngine } from '../src/core/engine.ts';
import { ModelRegistry } from '../src/core/registry.ts';
import { RecordingExecutor } from '../src/executors/dom.ts';
import { seededRandom } from '../src/ml/math.ts';
import { ThresholdPolicy } from '../src/policy/policy.ts';
import { HoverHeuristicPredictor } from '../src/predictors/hover.ts';
import { anonymizeView, RECORDED_TELEMETRY, TraceRecorder, type RecordedView } from '../src/recording/trace.ts';
import type { Sensor, TelemetryEmit } from '../src/types.ts';
import { FakeClock, link, page } from './helpers.ts';
import { createPointerPredictor } from '../src/predictors/pointer.ts';
import { replay } from '../tools/cursor-replay.ts';
import { syntheticUrl, traceFromRecord, withoutVerdict } from '../tools/own-traces.ts';

const A = page('/a');
const B = page('/b');
const C = page('/c');
const OTHER = 'https://other.test/x';

function setup() {
  const clock = new FakeClock();
  const records: RecordedView[] = [];
  const recorder = new TraceRecorder({ onRecord: (v) => records.push(v), viewport: () => ({ width: 1000, height: 800 }) });
  // Ссылки стоят на месте в документе (y = 250 и 500); во вьюпорте они сдвигаются при прокрутке.
  const scroll = { y: 0 };
  const engine = new PrefetchEngine({
    registry: new ModelRegistry({ predictors: [new HoverHeuristicPredictor()] }),
    policy: new ThresholdPolicy({ thresholds: { prefetch: 0.3 }, sameOriginOnly: false }),
    executor: new RecordingExecutor(),
    candidates: recorder.wrap({
      collect: () => [link('/b', 100, 250 - scroll.y), { ...link('/c', 100, 500 - scroll.y), url: OTHER, sameOrigin: false }],
    }),
    clock,
    random: seededRandom(1),
  });
  recorder.attach(engine);
  return { clock, engine, records, scroll };
}

test('TraceRecorder: курсор и ссылки в координатах документа, решения и исход клика', async () => {
  const { clock, engine, records, scroll } = setup();
  await engine.start();
  engine.emit('navigation', { url: A, type: 'load', trail: [page('/start')] });
  clock.advance(100);
  scroll.y = 200;
  engine.emit('scroll', { y: 200, velocity: 0 });
  clock.advance(100);
  engine.emit('pointer', { x: 150, y: 60 });
  engine.emit('link-hover', { url: B, phase: 'enter' });
  clock.advance(400); // наведение дольше 200 мс → эвристика, затем политика
  engine.emit('link-press', { url: B });
  clock.advance(80);
  engine.emit('link-click', { url: B });

  assert.equal(records.length, 1);
  const [view] = records;
  assert.equal(view.url, A);
  assert.deepEqual(view.trail, [page('/start')]);
  assert.deepEqual(view.viewport, [1000, 800]);
  assert.deepEqual(
    view.links.map((l) => [l.url, l.sameOrigin, l.rect]),
    [
      [B, true, [100, 250, 100, 20]], // измерено до прокрутки, координаты документа не меняются
      [OTHER, false, [100, 500, 100, 20]],
    ],
  );
  assert.deepEqual(view.steps, [
    ['s', 100, 200],
    ['p', 200, 150, 260],
    ['h', 200, 0, 1],
    ['d', 600, 0],
    ['c', 680, 0],
  ]);
  assert.ok(view.decisions.some(([t, l, action]) => l === 0 && action === 'prefetch' && t >= 400 && t < 680), JSON.stringify(view.decisions));
  assert.deepEqual(view.outcome, { t: 680, url: B, link: 0, kind: 'click' });
});

test('TraceRecorder: SPA-переход завершает предыдущий просмотр, пустые просмотры тоже записываются', async () => {
  const { clock, engine, records } = setup();
  await engine.start();
  engine.emit('navigation', { url: A, type: 'load', trail: [] });
  clock.advance(50);
  engine.emit('pointer', { x: 10, y: 10 });
  clock.advance(50);
  engine.emit('navigation', { url: C, type: 'push', trail: [A] });
  assert.equal(records.length, 1);
  assert.equal(records[0].url, A);
  assert.deepEqual(records[0].outcome, { t: 100, url: C, link: -1, kind: 'navigation', type: 'push' });

  clock.advance(1000);
  engine.emit('lifecycle', { phase: 'pagehide' }); // на C ничего не происходило
  assert.equal(records.length, 2);
  assert.equal(records[1].outcome.kind, 'unknown');
  assert.deepEqual([records[0].seq, records[1].seq, records[1].cause], [0, 1, 'push']);
  assert.equal(records[0].doc, records[1].doc);
});

test('TraceRecorder: обрезка длинной записи', async () => {
  const clock = new FakeClock();
  const records: RecordedView[] = [];
  const recorder = new TraceRecorder({ onRecord: (v) => records.push(v), maxSteps: 3 });
  const engine = new PrefetchEngine({ registry: new ModelRegistry(), policy: new ThresholdPolicy(), executor: new RecordingExecutor(), clock });
  recorder.attach(engine);
  await engine.start();
  engine.emit('navigation', { url: A, type: 'load', trail: [] });
  for (let i = 0; i < 10; i++) engine.emit('pointer', { x: i, y: i });
  engine.emit('lifecycle', { phase: 'pagehide' });
  assert.equal(records[0].steps.length, 3);
  assert.equal(records[0].truncated, true);
});

test('Движок включает сенсоры для записи, даже если моделям они не нужны', async () => {
  const started: string[] = [];
  const sensor = (id: string, kind: 'pointer' | 'scroll'): Sensor => ({
    id,
    produces: [kind],
    start: (_emit: TelemetryEmit) => void started.push(id),
    stop: () => {},
  });
  const sensors = [sensor('pointer', 'pointer'), sensor('scroll', 'scroll')];
  const plain = new PrefetchEngine({ registry: new ModelRegistry(), policy: new ThresholdPolicy(), executor: new RecordingExecutor(), sensors });
  await plain.start();
  assert.deepEqual(started, []);
  const recording = new PrefetchEngine({ registry: new ModelRegistry(), policy: new ThresholdPolicy(), executor: new RecordingExecutor(), sensors, telemetry: RECORDED_TELEMETRY });
  await recording.start();
  assert.deepEqual(started, ['pointer', 'scroll']);
  plain.stop();
  recording.stop();
});

test('anonymizeView: одинаковые адреса — одинаковые хеши, источники сохраняют связь, соль меняет всё', async () => {
  const view: RecordedView = {
    v: 1,
    url: A,
    trail: [B],
    start: 0,
    viewport: [0, 0],
    links: [
      { url: B, sameOrigin: true, rect: null },
      { url: OTHER, sameOrigin: false, rect: [1, 2, 3, 4] },
    ],
    steps: [],
    decisions: [],
    outcome: { t: 10, url: B, link: 0 },
  };
  const x = await anonymizeView(view, 'соль-1');
  const y = await anonymizeView(view, 'соль-2');
  assert.equal(x.trail[0], x.links[0].url);
  assert.equal(x.outcome.url, x.links[0].url);
  assert.equal(x.origin, x.links[0].origin);
  assert.notEqual(x.origin, x.links[1].origin);
  assert.match(x.url, /^[\w-]{16}$/);
  assert.ok(!JSON.stringify(x).includes('site.test') && !JSON.stringify(x).includes('other.test'));
  assert.notEqual(x.url, y.url);
  assert.deepEqual(x.links[1].rect, [1, 2, 3, 4]);
});

test('Запись → обезличивание → трасса воспроизведения: цель и источники сохраняются', async () => {
  const { clock, engine, records } = setup();
  await engine.start();
  engine.emit('navigation', { url: A, type: 'load', trail: [] });
  // Курсор летит к ссылке B (y = 250…270 в документе) и задерживается на ней.
  for (let i = 0; i <= 8; i++) {
    clock.advance(40);
    engine.emit('pointer', { x: 600 - i * 55, y: 600 - i * 43 });
  }
  engine.emit('link-hover', { url: B, phase: 'enter' });
  clock.advance(300);
  engine.emit('link-click', { url: B });

  const anonymous = await anonymizeView(records[0], 'соль');
  const trace = traceFromRecord(anonymous, 'x');
  assert.equal(trace.candidates.length, 2);
  assert.equal(trace.clicked, trace.candidates[0].url);
  assert.equal(new URL(trace.clicked!).origin, new URL(trace.pageUrl).origin); // B на том же сайте, что и A
  assert.notEqual(new URL(trace.candidates[1].url).origin, new URL(trace.pageUrl).origin);
  assert.deepEqual(
    trace.steps.filter((s) => s.kind !== 'pointer').map((s) => s.kind),
    ['link-hover', 'link-click', 'link-hover'],
  );

  const result = await replay([trace], { predictors: [createPointerPredictor()], thresholds: [0.1] });
  assert.ok(result.traces[0].outcomes[0].leadMs !== null, 'модель курсора должна назвать цель до клика');
});

test('syntheticUrl: хеши с разным регистром дают разные хосты', () => {
  assert.notEqual(new URL(syntheticUrl('a', 'AAAAAAAAAAAAAAAA')).host, new URL(syntheticUrl('a', 'aaaaaaaaaaaaaaaa')).host);
});

test('withoutVerdict: потеря наблюдения и ожидание нажатой ссылки — не отказ, уход по адресу — отказ', () => {
  const view = (seq: number, cause: 'load' | 'reopen', kind: 'click' | 'unknown', url: string | null, exit?: string) =>
    ({ doc: 'd', seq, cause, outcome: { t: 1, url, link: -1, kind }, ...(exit ? { exit: { url: exit, qualifiers: [] } } : {}) }) as unknown as RecordedView;
  const clicked = view(0, 'load', 'click', B);
  const waiting = view(1, 'reopen', 'unknown', null, B);
  const elsewhere = view(1, 'reopen', 'unknown', null, C);
  const lost = view(5, 'load', 'unknown', null);
  assert.deepEqual([...withoutVerdict([clicked, waiting, lost])], [waiting, lost]);
  assert.equal(withoutVerdict([clicked, elsewhere]).size, 0);
});
