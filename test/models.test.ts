import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OnlineLogisticRegression } from '../src/ml/logistic.ts';
import { seededRandom } from '../src/ml/math.ts';
import { MarkovPredictor } from '../src/predictors/markov.ts';
import { HoverHeuristicPredictor } from '../src/predictors/hover.ts';
import { createLinkGeometryPredictor } from '../src/predictors/link-geometry.ts';
import { createPointerPredictor } from '../src/predictors/pointer.ts';
import type { TelemetryEvent } from '../src/types.ts';
import { context, link, page } from './helpers.ts';

const nav = (url: string, trail: string[], type: 'load' | 'push' | 'replace' = 'load'): TelemetryEvent => ({
  kind: 'navigation',
  ts: 0,
  data: { url, type, trail },
});

test('марковская модель ранжирует переходы по частоте и сглаживает оценку', () => {
  const m = new MarkovPredictor({ order: 1, prior: 1 });
  for (let i = 0; i < 3; i++) m.observe(nav('/b', ['/a']));
  m.observe(nav('/c', ['/a']));

  const res = m.predict({ history: ['/a'] });
  assert.deepEqual(res.map((p) => p.url), ['/b', '/c']);
  assert.equal(res[0].probability, 3 / 5); // 3 из 4 наблюдений + псевдосчётчик
  assert.equal(res[1].probability, 1 / 5);
});

test('марковская модель использует длинный контекст и отступает к короткому', () => {
  const m = new MarkovPredictor({ order: 2, minSupport: 2 });
  // После /x → /a пользователь идёт в /b, после /y → /a — в /c.
  for (let i = 0; i < 3; i++) m.observe(nav('/b', ['/x', '/a']));
  for (let i = 0; i < 3; i++) m.observe(nav('/c', ['/y', '/a']));

  assert.equal(m.predict({ history: ['/x', '/a'] })[0].url, '/b');
  assert.equal(m.predict({ history: ['/y', '/a'] })[0].url, '/c');
  // Незнакомый контекст второго порядка → оценка по первому порядку: оба исхода равновероятны.
  const fallback = m.predict({ history: ['/z', '/a'] });
  assert.equal(fallback.length, 2);
  assert.equal(fallback[0].probability, fallback[1].probability);
});

test('марковская модель игнорирует replace и перезагрузку', () => {
  const m = new MarkovPredictor();
  m.observe(nav('/b', ['/a'], 'replace'));
  m.observe(nav('/a', ['/a']));
  assert.equal(m.size, 0);
});

test('состояние марковской модели переносится между экземплярами', () => {
  const a = new MarkovPredictor();
  a.observe(nav('/b', ['/a']));
  const b = new MarkovPredictor();
  b.importState(JSON.parse(JSON.stringify(a.exportState())));
  assert.deepEqual(b.predict({ history: ['/a'] }), a.predict({ history: ['/a'] }));
  b.reset();
  assert.deepEqual(b.predict({ history: ['/a'] }), []);
});

test('забывание уменьшает вес старых переходов', () => {
  const m = new MarkovPredictor({ order: 1, decay: 0.5, prior: 0 });
  for (let i = 0; i < 5; i++) m.observe(nav('/old', ['/a']));
  for (let i = 0; i < 3; i++) m.observe(nav('/new', ['/a']));
  assert.equal(m.predict({ history: ['/a'] })[0].url, '/new');
});

test('логистическая регрессия обучается онлайн на разделимой выборке', () => {
  const model = new OnlineLogisticRegression(2, { learningRate: 0.5, l2: 0 });
  const random = seededRandom(1);
  for (let i = 0; i < 2000; i++) {
    const x = [random(), random()];
    model.update(x, x[0] > x[1] ? 1 : 0);
  }
  assert.ok(model.predict([0.9, 0.1]) > 0.9);
  assert.ok(model.predict([0.1, 0.9]) < 0.1);
  assert.equal(model.updates, 2000);
});

test('логистическая регрессия: априорные веса, перенос и сброс состояния', () => {
  const prior = { weights: [2, -1], bias: -1 };
  const a = new OnlineLogisticRegression(2, prior);
  const before = a.predict([1, 1]);
  assert.ok(Math.abs(before - 0.5) < 1e-9); // 2 − 1 − 1 = 0

  a.update([1, 1], 1);
  assert.ok(a.predict([1, 1]) > before);

  const b = new OnlineLogisticRegression(2, prior);
  b.importState(a.exportState());
  assert.equal(b.predict([1, 1]), a.predict([1, 1]));

  // Состояние другой размерности не должно ломать модель.
  b.importState({ w: [1, 2, 3], b: 0 });
  assert.equal(b.predict([1, 1]), a.predict([1, 1]));

  b.reset();
  assert.equal(b.predict([1, 1]), before);
});

test('модель геометрии предпочитает крупную центральную ссылку', () => {
  const p = createLinkGeometryPredictor();
  const res = p.predict(context({ candidates: [link('/small', 10, 780, 40, 10), link('/hero', 300, 300, 400, 200)] }));
  const byUrl = Object.fromEntries(res.map((r) => [r.url, r.probability]));
  assert.ok(byUrl[page('/hero')] > byUrl[page('/small')]);
  assert.ok(byUrl[page('/hero')] < 0.3, 'до обучения модель не должна быть самоуверенной');
  assert.equal(res[0].features?.length, 7);
});

test('модель геометрии дообучается на размеченных примерах', () => {
  const p = createLinkGeometryPredictor();
  const ctx = context({ candidates: [link('/small', 10, 780, 40, 10), link('/hero', 300, 300, 400, 200)] });
  const [small] = p.predict(ctx);
  // Пользователь раз за разом выбирает маленькую ссылку внизу.
  for (let i = 0; i < 500; i++) {
    const [s, hero] = p.predict(ctx);
    p.learn([
      { ...s, label: 1, weight: 1, leadMs: 0 },
      { ...hero, label: 0, weight: 1, leadMs: 0 },
    ]);
  }
  const [after, hero] = p.predict(ctx);
  assert.ok(after.probability > small.probability * 5);
  assert.ok(after.probability > hero.probability);
});

function pointerTrack(points: [number, number][], endTs: number, stepMs = 40): TelemetryEvent[] {
  return points.map(([x, y], i) => ({ kind: 'pointer', ts: endTs - (points.length - 1 - i) * stepMs, data: { x, y } }));
}

test('модель курсора выделяет ссылку по направлению движения', () => {
  const p = createPointerPredictor();
  // Курсор движется вправо со скоростью 1 px/мс; /ahead — по ходу, /behind — позади.
  const events = pointerTrack([[200, 400], [240, 400], [280, 400], [320, 400], [360, 400]], 1000);
  const res = p.predict(context({ events, candidates: [link('/ahead', 500, 390), link('/behind', 20, 390)] }));
  const byUrl = Object.fromEntries(res.map((r) => [r.url, r]));
  const ahead = byUrl[page('/ahead')];
  const behind = byUrl[page('/behind')];
  assert.ok(ahead.probability > behind.probability * 3);
  const [, heading, , onPath] = ahead.features!;
  assert.ok(heading > 0.99);
  assert.equal(onPath, 1);
  assert.ok(behind.features![1] < -0.99);
});

test('модель курсора: наведение повышает оценку, а без движений модель молчит', () => {
  const p = createPointerPredictor();
  const target = link('/target', 300, 300);
  const inside = pointerTrack([[350, 310], [350, 310]], 1000);
  const hovered: TelemetryEvent = { kind: 'link-hover', ts: 700, data: { url: target.url, phase: 'enter' } };

  const [plain] = p.predict(context({ events: inside, candidates: [target] }));
  const [dwelled] = p.predict(context({ events: [...inside, hovered], candidates: [target] }));
  assert.ok(dwelled.probability > plain.probability);
  assert.ok(dwelled.probability > 0.5);

  assert.deepEqual(p.predict(context({ candidates: [target] })), []);
  assert.deepEqual(p.predict(context({ now: 60_000, events: inside, candidates: [target] })), []);
});

test('эвристика наведения срабатывает после порога и на нажатие', () => {
  const p = new HoverHeuristicPredictor({ dwellMs: 200 });
  const enter = (ts: number): TelemetryEvent => ({ kind: 'link-hover', ts, data: { url: '/a', phase: 'enter' } });
  assert.deepEqual(p.predict(context({ now: 1000, events: [enter(900)] })), []);
  assert.deepEqual(p.predict(context({ now: 1000, events: [enter(700)] })), [{ url: '/a', probability: 0.5 }]);
  const press: TelemetryEvent = { kind: 'link-press', ts: 990, data: { url: '/b' } };
  assert.deepEqual(p.predict(context({ now: 1000, events: [press] })), [{ url: '/b', probability: 0.9 }]);
});
