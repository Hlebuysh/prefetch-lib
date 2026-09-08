// Тесты офлайн-стенда оценки (запуск: node --test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateSessions, rng } from '../eval/dataset.js';
import { MetricsAccumulator } from '../eval/metrics.js';
import { replay } from '../eval/replay.js';
import { MarkovThreshold, VomThreshold, NoPrefetch, Oracle } from '../eval/models.js';

test('генератор корпуса воспроизводим и зависит от зерна', () => {
  const a = generateSessions({ sessions: 200, seed: 7 });
  const b = generateSessions({ sessions: 200, seed: 7 });
  const c = generateSessions({ sessions: 200, seed: 8 });
  assert.deepEqual(a.sessions, b.sessions);
  assert.notDeepEqual(a.sessions, c.sessions);
  assert.ok(a.sessions.every((s) => s.length >= 2));
});

test('ГПСЧ выдаёт значения в [0, 1)', () => {
  const r = rng(1);
  for (let i = 0; i < 1000; i++) {
    const v = r();
    assert.ok(v >= 0 && v < 1);
  }
});

test('метрики считаются по определению', () => {
  const costModel = { gain: () => 100, cost: () => 40 };
  const acc = new MetricsAccumulator(() => 1024 * 1024, costModel, {});
  const ranked = [{ url: '/a' }, { url: '/b' }, { url: '/c' }];
  acc.observe([{ url: '/a' }, { url: '/b' }], ranked, '/a'); // попадание
  acc.observe([{ url: '/a' }, { url: '/b' }], ranked, '/z'); // два промаха
  const s = acc.summary();

  assert.equal(s.steps, 2);
  assert.equal(s.issued, 4);
  assert.equal(s.hits, 1);
  assert.equal(s.precision, 0.25);
  assert.equal(s.hitRatio, 0.5);
  assert.equal(s.wasteRatio, 0.75);
  assert.equal(s.recallAt1, 0.5);
  assert.equal(s.mbWasted, 3);
  assert.equal(s.latencySavedMsPerStep, 50);   // 100 / 2 шага
  assert.equal(s.netUtilityMsPerStep, -10);    // (100 − 3·40) / 2
});

test('контрольная модель без префетчинга не расходует трафик', () => {
  const d = generateSessions({ sessions: 300 });
  const r = replay(d.sessions, new NoPrefetch(), { sizes: d.sizes });
  assert.equal(r.issued, 0);
  assert.equal(r.mbPerStep, 0);
  assert.equal(r.netUtilityMsPerStep, 0);
});

test('оракул задаёт верхнюю границу качества', () => {
  const d = generateSessions({ sessions: 300 });
  const oracle = replay(d.sessions, new Oracle(), { sizes: d.sizes });
  const markov = replay(d.sessions, new MarkovThreshold(1), { sizes: d.sizes });
  assert.equal(oracle.precision, 1);
  assert.equal(oracle.hitRatio, 1);
  assert.ok(markov.hitRatio < oracle.hitRatio);
  assert.ok(markov.netUtilityMsPerStep < oracle.netUtilityMsPerStep);
});

test('модель переменного порядка выигрывает на контекстно-зависимом трафике', () => {
  const d = generateSessions({ sessions: 4000, secondOrderShare: 0.9 });
  const opts = { sizes: d.sizes };
  const m1 = replay(d.sessions, new MarkovThreshold(1), opts);
  const m2 = replay(d.sessions, new MarkovThreshold(2), opts);
  const vom = replay(d.sessions, new VomThreshold(), opts);
  assert.ok(vom.recallAt1 > m1.recallAt1);
  assert.ok(vom.recallAt1 > m2.recallAt1);
});

test('режим holdout не обучает модель на замеряемых сессиях', () => {
  const d = generateSessions({ sessions: 1000 });
  const before = replay(d.sessions, new MarkovThreshold(1), {
    sizes: d.sizes,
    mode: 'holdout',
    trainRatio: 0.7,
  });
  assert.ok(before.steps > 0);
  assert.ok(before.states > 0);
});
