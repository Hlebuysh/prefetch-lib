// Тесты критерия полезности предзагрузки (запуск: node --test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UtilitySelector, ResourceSizeModel, readNetworkContext } from '../src/utility.js';
import { Prefetcher } from '../src/prefetcher.js';
import { DEFAULT_CONFIG } from '../src/config.js';

const NET_4G = { effectiveType: '4g', saveData: false, rttMs: 100, downlinkMbps: 10 };
const NET_3G_SAVE = { effectiveType: '3g', saveData: true, rttMs: 270, downlinkMbps: 1.5 };

const selector = (over = {}, sizeModel) =>
  new UtilitySelector({ ...DEFAULT_CONFIG, ...over }, sizeModel);

test('полезность растёт с вероятностью и меняет знак', () => {
  const s = selector();
  const high = s.evaluate({ url: '/a', probability: 0.9 }, NET_4G);
  const low = s.evaluate({ url: '/a', probability: 0.02 }, NET_4G);
  assert.ok(high.utility > low.utility);
  assert.ok(high.utility > 0);
  assert.ok(low.utility < 0);
});

test('порог безубыточности вычисляется из объёма ресурса и условий сети', () => {
  const sizes = new ResourceSizeModel(DEFAULT_CONFIG.defaultResourceBytes);
  sizes.observe('/heavy', 8 * 1024 * 1024);
  const s = selector({}, sizes);

  // Порог растёт с объёмом: у лёгкого ресурса выигрыш почти целиком состоит
  // из сэкономленного RTT, который не оплачивается трафиком.
  for (const net of [NET_4G, NET_3G_SAVE]) {
    assert.ok(s.breakEvenProbability('/heavy', net) > s.breakEvenProbability('/light', net));
  }

  // Потолок этого роста задаёт сеть: на быстром соединении он около 0.23,
  // в режиме экономии трафика — выше 0.5, то есть предзагрузка требует
  // уверенности, недостижимой для маргинальных кандидатов.
  assert.ok(s.breakEvenProbability('/heavy', NET_4G) < 0.25);
  assert.ok(s.breakEvenProbability('/heavy', NET_3G_SAVE) > 0.5);

  // Одна и та же уверенность даёт разные решения в разных условиях.
  const p = 0.4;
  assert.ok(s.evaluate({ url: '/heavy', probability: p }, NET_4G).utility > 0);
  assert.ok(s.evaluate({ url: '/heavy', probability: p }, NET_3G_SAVE).utility < 0);
});

test('режим экономии трафика отсекает маргинальных кандидатов', () => {
  const s = selector();
  const candidates = [
    { url: '/a', probability: 0.95 },
    { url: '/b', probability: 0.3 },
    { url: '/c', probability: 0.26 },
  ];
  const fast = s.select(candidates, NET_4G).map((c) => c.url);
  const saving = s.select(candidates, NET_3G_SAVE).map((c) => c.url);
  assert.deepEqual(fast, ['/a', '/b', '/c']);
  assert.ok(saving.length < fast.length);
  assert.ok(saving.every((u) => fast.includes(u)));
});

test('бюджет ограничивает суммарный объём предзагрузки', () => {
  const sizes = new ResourceSizeModel(500 * 1024);
  const s = selector({ prefetchBudgetBytes: 1024 * 1024, maxConcurrentPrefetch: 5 }, sizes);
  const chosen = s.select(
    [
      { url: '/a', probability: 0.9 },
      { url: '/b', probability: 0.8 },
      { url: '/c', probability: 0.7 },
    ],
    NET_4G
  );
  const total = chosen.reduce((acc, c) => acc + c.bytes, 0);
  assert.ok(total <= 1024 * 1024);
  assert.equal(chosen.length, 2);
});

test('кандидаты упорядочены по убыванию полезности', () => {
  const chosen = selector().select(
    [
      { url: '/low', probability: 0.28 },
      { url: '/high', probability: 0.9 },
      { url: '/mid', probability: 0.5 },
    ],
    NET_4G
  );
  assert.deepEqual(chosen.map((c) => c.url), ['/high', '/mid', '/low']);
});

test('уверенность отображается в уровень eagerness', () => {
  const s = selector();
  assert.equal(s.eagerness({ probability: 0.8 }), 'immediate');
  assert.equal(s.eagerness({ probability: 0.5 }), 'eager');
  assert.equal(s.eagerness({ probability: 0.3 }), 'moderate');
  assert.equal(s.eagerness({ probability: 0.1 }), 'conservative');
});

test('высокая полезность повышает кандидата до prerender', () => {
  const s = selector({ prerenderUtilityMs: 100 });
  assert.equal(s.strategy({ utility: 500 }), 'prerender');
  assert.equal(s.strategy({ utility: 10 }), 'prefetch');
});

test('правила Speculation Rules группируются по стратегии и eagerness', () => {
  const rules = new Prefetcher(DEFAULT_CONFIG).buildRules([
    { url: '/a', strategy: 'prefetch', eagerness: 'immediate' },
    { url: '/b', strategy: 'prefetch', eagerness: 'immediate' },
    { url: '/c', strategy: 'prefetch', eagerness: 'moderate' },
    { url: '/d', strategy: 'prerender', eagerness: 'immediate' },
  ]);
  assert.equal(rules.prefetch.length, 2);
  assert.deepEqual(rules.prefetch[0], {
    source: 'list',
    urls: ['/a', '/b'],
    eagerness: 'immediate',
  });
  assert.deepEqual(rules.prerender, [
    { source: 'list', urls: ['/d'], eagerness: 'immediate' },
  ]);
});

test('сетевой контекст читается с запасными значениями', () => {
  assert.equal(readNetworkContext({}).effectiveType, '4g');
  const slow = readNetworkContext({ connection: { effectiveType: '2g', saveData: true } });
  assert.equal(slow.effectiveType, '2g');
  assert.equal(slow.saveData, true);
  assert.ok(slow.rttMs > readNetworkContext({}).rttMs);
});

test('оценка объёма уточняется по наблюдениям', () => {
  const m = new ResourceSizeModel(1000);
  assert.equal(m.estimate('/x'), 1000);
  m.observe('/x', 3000);
  m.observe('/x', 5000);
  assert.equal(m.estimate('/x'), 4000);
});
