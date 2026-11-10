import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HedgeCombiner } from '../src/combiners/hedge.ts';
import { StackingCombiner } from '../src/combiners/stacking.ts';
import { MaxCombiner, NoisyOrCombiner } from '../src/combiners/static.ts';
import { labelRounds, RoundLog, type Round } from '../src/core/feedback.ts';
import { isPrefetchable, normalizeUrl } from '../src/core/url.ts';
import { seededRandom } from '../src/ml/math.ts';
import { ThresholdPolicy, UtilityPolicy } from '../src/policy/policy.ts';
import type { Environment, Prediction, ScoredCandidate } from '../src/types.ts';
import { page } from './helpers.ts';

const votes = (table: Record<string, Prediction[]>) => new Map(Object.entries(table));
const scored = (url: string, probability: number): ScoredCandidate => ({ url, probability, contributions: {} });
const env = (overrides: Partial<Environment> = {}): Environment => ({
  saveData: false,
  visible: true,
  pageUrl: page('/'),
  downlinkMbps: 10,
  ...overrides,
});

// ───────────────────────────── URL ─────────────────────────────

test('нормализация URL убирает фрагмент и рекламные метки, сортирует параметры', () => {
  assert.equal(normalizeUrl('/p?b=2&utm_source=x&a=1#top', 'https://site.test/'), 'https://site.test/p?a=1&b=2');
  assert.equal(normalizeUrl('https://site.test/p#a'), normalizeUrl('https://site.test/p#b'));
});

test('небезопасные и недокументные адреса не предзагружаются', () => {
  const here = page('/');
  assert.equal(isPrefetchable(page('/catalog'), here), true);
  assert.equal(isPrefetchable(page('/logout'), here), false);
  assert.equal(isPrefetchable(page('/cart/add?id=1'), here), false);
  assert.equal(isPrefetchable(page('/files/report.pdf'), here), false);
  assert.equal(isPrefetchable('mailto:a@b.c', here), false);
  assert.equal(isPrefetchable(here, here), false);
});

// ───────────────────────────── Комбинаторы ─────────────────────────────

test('max и noisy-or объединяют оценки моделей', () => {
  const input = votes({
    a: [{ url: '/x', probability: 0.5 }, { url: '/y', probability: 0.2 }],
    b: [{ url: '/x', probability: 0.5 }],
  });
  const max = new MaxCombiner().combine(input);
  assert.deepEqual(max.map((s) => [s.url, s.probability]), [['/x', 0.5], ['/y', 0.2]]);
  assert.deepEqual(max[0].contributions, { a: 0.5, b: 0.5 });

  const or = new NoisyOrCombiner().combine(input);
  assert.equal(or[0].probability, 0.75); // 1 − 0.5·0.5
  assert.ok(Math.abs(or[1].probability - 0.2) < 1e-9);
});

test('hedge переносит вес на более точную модель и не штрафует молчащую', () => {
  const hedge = new HedgeCombiner();
  const input = votes({ good: [{ url: '/x', probability: 0.9 }], bad: [{ url: '/x', probability: 0.1 }] });
  assert.equal(hedge.combine(input)[0].probability, 0.5);

  for (let i = 0; i < 20; i++) {
    hedge.learn([{ url: '/x', probability: 0.5, label: 1, weight: 1, contributions: { good: 0.9, bad: 0.1 } }]);
  }
  assert.ok(hedge.shares().good > 0.9);
  assert.ok(hedge.combine(input)[0].probability > 0.8);

  // Пример, где высказалась одна модель, веса не меняет.
  const before = hedge.shares();
  hedge.learn([{ url: '/y', probability: 0.9, label: 0, weight: 1, contributions: { good: 0.9 } }]);
  assert.deepEqual(hedge.shares(), before);

  const restored = new HedgeCombiner();
  restored.importState(JSON.parse(JSON.stringify(hedge.exportState())));
  assert.deepEqual(restored.shares(), before);
});

test('стекинг до обучения повторяет максимум, после — учитывает надёжность моделей', () => {
  const stack = new StackingCombiner({ predictorIds: ['good', 'noisy'] });
  const input = votes({ good: [{ url: '/x', probability: 0.3 }], noisy: [{ url: '/x', probability: 0.8 }] });
  assert.ok(Math.abs(stack.combine(input)[0].probability - 0.8) < 1e-9);

  // «noisy» всегда уверена, но права лишь в половине случаев; «good» информативна.
  const random = seededRandom(7);
  for (let i = 0; i < 3000; i++) {
    const label = random() < 0.5 ? 1 : 0;
    stack.learn([{ url: '/x', probability: 0, label, weight: 1, contributions: { good: label ? 0.9 : 0.05, noisy: 0.8 } }]);
  }
  const yes = stack.combine(votes({ good: [{ url: '/x', probability: 0.9 }], noisy: [{ url: '/x', probability: 0.8 }] }));
  const no = stack.combine(votes({ good: [{ url: '/x', probability: 0.05 }], noisy: [{ url: '/x', probability: 0.8 }] }));
  assert.ok(yes[0].probability > 0.7);
  assert.ok(no[0].probability < 0.3);
});

// ───────────────────────────── Политики ─────────────────────────────

test('пороговая политика выбирает действие по вероятности', () => {
  const policy = new ThresholdPolicy({ actions: ['preconnect', 'prefetch', 'prerender'] });
  const decisions = policy.decide(
    [scored(page('/sure'), 0.9), scored(page('/likely'), 0.4), scored(page('/maybe'), 0.05)],
    env(),
    new Map(),
  );
  assert.deepEqual(decisions.map((d) => [d.url, d.action]), [
    [page('/sure'), 'prerender'],
    [page('/likely'), 'prefetch'],
  ]);
});

test('политика полезности: порог p* = λC / (B + λC) растёт на медленной сети', () => {
  const policy = new UtilityPolicy({ thrift: 4 });
  // λ = 4·8/10 = 3.2 мс/КБ; prefetch: 3.2·35 / (400 + 3.2·35).
  assert.ok(Math.abs(policy.threshold('prefetch', { downlinkMbps: 10 }) - 112 / 512) < 1e-9);
  assert.ok(policy.threshold('prefetch', { downlinkMbps: 1 }) > 0.7);
  assert.ok(policy.threshold('prerender', { downlinkMbps: 10 }) > policy.threshold('prefetch', { downlinkMbps: 10 }));

  const candidates = [scored(page('/a'), 0.5)];
  assert.equal(policy.decide(candidates, env({ downlinkMbps: 10 }), new Map())[0].action, 'prefetch');
  assert.deepEqual(policy.decide(candidates, env({ downlinkMbps: 1 }), new Map()), []);
});

test('ограничения политики: экономия трафика, фон, чужой источник, чёрный список, лимиты', () => {
  const policy = new ThresholdPolicy({ limits: { prefetch: 2 } });
  const many = [0.9, 0.8, 0.7, 0.6].map((p, i) => scored(page(`/p${i}`), p));

  assert.deepEqual(policy.decide(many, env({ saveData: true }), new Map()), []);
  assert.deepEqual(policy.decide(many, env({ visible: false }), new Map()), []);
  assert.deepEqual(policy.decide(many, env({ effectiveType: '2g' }), new Map()), []);
  assert.equal(policy.decide(many, env(), new Map()).length, 2);

  // prerender по умолчанию запрещён → спуск к prefetch; чужой источник → только preconnect.
  const mixed = policy.decide([scored(page('/in'), 0.95), scored('https://other.test/out', 0.95)], env(), new Map());
  assert.deepEqual(mixed.map((d) => d.action), ['prefetch', 'preconnect']);

  assert.deepEqual(policy.decide([scored(page('/logout'), 0.99)], env(), new Map()), []);
});

test('политика не повторяет выполненное и повышает prefetch до prerender', () => {
  const policy = new ThresholdPolicy({ actions: ['prefetch', 'prerender'] });
  const active = new Map([[page('/a'), 'prefetch' as const]]);
  assert.deepEqual(policy.decide([scored(page('/a'), 0.5)], env(), active), []);
  assert.deepEqual(policy.decide([scored(page('/a'), 0.9)], env(), active), [
    { url: page('/a'), action: 'prerender', probability: 0.9 },
  ]);
});

// ───────────────────────────── Разметка ─────────────────────────────

const round = (ts: number, table: Record<string, Prediction[]>): Round => {
  const perPredictor = votes(table);
  return { ts, perPredictor, scored: new MaxCombiner().combine(perPredictor) };
};

test('разметка учитывает горизонт модели и добавляет промахи', () => {
  const rounds = [
    round(0, { slow: [{ url: '/x', probability: 0.3 }], fast: [{ url: '/x', probability: 0.6 }] }),
    round(9000, { slow: [{ url: '/y', probability: 0.3 }], fast: [{ url: '/x', probability: 0.9 }] }),
  ];
  const fb = labelRounds(rounds, { pageUrl: '/', url: '/x', ts: 10_000 }, { horizons: new Map([['fast', 1500]]) });

  // «fast»: такт за 10 с до клика — вне горизонта (метка 0), за 1 с — внутри (метка 1).
  assert.deepEqual(fb.examples.fast.map((e) => [e.label, e.leadMs]), [[0, 10_000], [1, 1000]]);
  // «slow» во втором такте не назвала /x: промах с p = 0 плюс отрицательный пример для /y.
  assert.deepEqual(fb.examples.slow.map((e) => [e.url, e.label, e.probability]), [
    ['/x', 1, 0.3],
    ['/x', 1, 0],
    ['/y', 0, 0.3],
  ]);
  assert.equal(fb.combined.filter((e) => e.label === 1).length, 2);
});

test('прореживание отрицательных примеров сохраняет суммарный вес', () => {
  const predictions = Array.from({ length: 50 }, (_, i) => ({ url: `/n${i}`, probability: 0.01 }));
  const fb = labelRounds(
    [round(0, { m: [...predictions, { url: '/x', probability: 0.5 }] })],
    { pageUrl: '/', url: '/x', ts: 100 },
    { negativesPerRound: 5, random: seededRandom(3) },
  );
  const negatives = fb.examples.m.filter((e) => e.label === 0);
  assert.equal(negatives.length, 5);
  assert.equal(negatives.reduce((sum, e) => sum + e.weight, 0), 50);
  assert.equal(fb.examples.m.filter((e) => e.label === 1).length, 1);
});

test('страница закрыта без перехода — все примеры отрицательные', () => {
  const fb = labelRounds([round(0, { m: [{ url: '/x', probability: 0.5 }] })], { pageUrl: '/', url: null, ts: 100 });
  assert.deepEqual(fb.examples.m.map((e) => e.label), [0]);
  assert.deepEqual(fb.combined.map((e) => e.label), [0]);
});

test('журнал тактов хранит последние такты и выборку из более ранних', () => {
  const log = new RoundLog({ recent: 3, sampled: 2, random: seededRandom(1) });
  for (let ts = 0; ts < 100; ts++) log.push(round(ts, {}));
  const kept = log.rounds().map((r) => r.ts);
  assert.equal(kept.length, 5);
  assert.deepEqual(kept.slice(-3), [97, 98, 99]);
  assert.ok(kept[0] < 97 && kept[1] < 97);
  log.clear();
  assert.deepEqual(log.rounds(), []);
});
