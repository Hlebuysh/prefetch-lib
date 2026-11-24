import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPointerPredictor, HoverHeuristicPredictor } from '../src/index.ts';
import type { RoundReport } from '../src/index.ts';
import { agreement, layoutWidth, parseLog, resolveHref, type CursorEvent, type SerpGeometry, type SerpLayout } from '../tools/cursor-data.ts';
import { buildTrace, evaluateTrace, recallAtWaste, replay, ReplayClock, summarizePolicy, summarizeThresholds, type Trace } from '../tools/cursor-replay.ts';

const PAGE = 'https://www.google.com/search?q=test';

test('parseLog: пропускает заголовок, сохраняет XPath с пробелами, сортирует по времени', () => {
  const events = parseLog(
    [
      'cursor timestamp xpos ypos event xpath attrs extras',
      '0 1005 30 40 click //*[@id=\'a b\']/span {} {"inTarget":true}',
      '0 1000 0 0 load / {} {}',
      '0 1005 30 40 mouseup //*[@id=\'a b\'] {} {}',
      'мусор',
    ].join('\r\n'),
  );
  assert.deepEqual(
    events.map((e) => [e.ts, e.type, e.xpath]),
    [
      [1000, 'load', '/'],
      [1005, 'click', "//*[@id='a b']/span"],
      [1005, 'mouseup', "//*[@id='a b']"],
    ],
  );
});

test('layoutWidth: ширина документа, а при нулевой или широкой — окно без полосы прокрутки', () => {
  assert.equal(layoutWidth({ window: { width: 1366, height: 638 }, document: { width: 1349, height: 2000 } }), 1349);
  assert.equal(layoutWidth({ window: { width: 1366, height: 638 }, document: { width: 0, height: 0 } }), 1349);
  assert.equal(layoutWidth({ window: { width: 1000, height: 638 }, document: { width: 1200, height: 2000 } }), 983);
});

test('agreement: событие засчитывается, если курсор внутри прямоугольника своего элемента', () => {
  const boxes: ([number, number, number, number] | null)[] = [[0, 0, 100, 20], null];
  const points = [
    { x: 50, y: 10, xpath: 0 }, // внутри
    { x: 101, y: 21, xpath: 0 }, // на границе допуска
    { x: 150, y: 10, xpath: 0 }, // мимо
    { x: 50, y: 10, xpath: 1 }, // элемент не отрисован
  ];
  assert.deepEqual(agreement(points, boxes), [2, 4]);
});

test('resolveHref: относительные адреса — от выдачи, javascript: и новые вкладки отбрасываются', () => {
  assert.equal(resolveHref('/url?q=1'), 'https://www.google.com/url?q=1');
  assert.equal(resolveHref('https://ex.test/p'), 'https://ex.test/p');
  assert.equal(resolveHref('javascript:void(0)'), null);
  assert.equal(resolveHref('/x', '_blank'), null);
});

/** Страница с двумя ссылками: A вверху слева, B внизу справа. */
const geometry: SerpGeometry = {
  anchors: [
    { href: '/a', target: '' },
    { href: 'https://ex.test/b', target: '' },
    { href: 'javascript:void(0)', target: '' },
    { href: '/c', target: '_blank' },
  ],
  xpaths: ['//a1', '//a2', '//div', '//a2/span'],
  xpathAnchor: [0, 1, -1, 1],
  layouts: [],
  layoutIndex: {},
  fit: {},
};
const layout: SerpLayout = {
  docHeight: 1000,
  anchorBoxes: [[100, 100, 100, 20], [600, 400, 100, 20], [10, 10, 10, 10], [10, 30, 10, 10]],
  xpathBoxes: [],
};
const A = 'https://www.google.com/a';
const B = 'https://ex.test/b';
const ev = (ts: number, type: string, xpath: string, x = 0, y = 0): CursorEvent => ({ ts, type, xpath, x, y });

test('buildTrace: наведение по XPath, нажатие, клик и обрыв трассы на клике', () => {
  const trace = buildTrace(
    'log',
    [
      ev(0, 'load', '/'),
      ev(100, 'mousemove', '//div', 300, 300),
      ev(200, 'mousemove', '//a2/span', 650, 410),
      ev(300, 'mousemove', '//div', 500, 300),
      ev(400, 'mouseover', '//a1', 150, 110),
      ev(500, 'mousedown', '//a1', 150, 110),
      ev(600, 'click', '//a1', 150, 110),
      ev(700, 'mousemove', '//a2', 650, 410),
    ],
    geometry,
    layout,
    PAGE,
  );
  assert.equal(trace.clicked, A);
  assert.equal(trace.start, 0);
  assert.deepEqual(
    trace.candidates.map((c) => [c.url, c.rect, c.sameOrigin]),
    [
      [A, { x: 100, y: 100, width: 100, height: 20 }, true],
      [B, { x: 600, y: 400, width: 100, height: 20 }, false],
    ],
  );
  assert.deepEqual(
    trace.steps.filter((s) => s.kind !== 'pointer').map((s) => [s.ts, s.kind, 'url' in s ? s.url : '', 'phase' in s ? s.phase : '']),
    [
      [200, 'link-hover', B, 'enter'],
      [300, 'link-hover', B, 'leave'],
      [400, 'link-hover', A, 'enter'],
      [500, 'link-press', A, ''],
      [600, 'link-click', A, ''],
      [600, 'link-hover', A, 'leave'],
    ],
  );
  assert.equal(trace.steps.filter((s) => s.kind === 'pointer').length, 6);
});

test('ReplayClock: таймеры срабатывают по порядку, время не идёт назад', () => {
  const clock = new ReplayClock();
  const fired: string[] = [];
  clock.setTimeout(() => fired.push('b'), 200);
  clock.setTimeout(() => {
    fired.push('a');
    clock.setTimeout(() => fired.push('c'), 50);
  }, 100);
  clock.advanceTo(160);
  assert.deepEqual(fired, ['a', 'c']);
  clock.advanceTo(100);
  assert.equal(clock.now(), 160);
  clock.advanceTo(1000);
  assert.deepEqual(fired, ['a', 'c', 'b']);
});

test('evaluateTrace: первое достижение порога, лишние загрузки и удержание цели первой', () => {
  const round = (ts: number, scored: [string, number][]): RoundReport => ({
    ts,
    scored: scored.map(([url, probability]) => ({ url, probability, contributions: {} })),
    decisions: [],
  });
  const rounds = [round(100, [[A, 0.3]]), round(200, [[B, 0.4], [A, 0.35]]), round(300, [[B, 0.6], [A, 0.2]]), round(400, [[B, 0.8]])];
  const result = evaluateTrace({ id: 't', clicked: B }, rounds, 1000, [0.3, 0.5]);
  assert.deepEqual(result.outcomes, [
    { fetched: 2, leadMs: 800 },
    { fetched: 1, leadMs: 700 },
  ]);
  assert.equal(result.top1AtClick, true);
  assert.equal(result.top1LeadMs, 800);

  const [s03] = summarizeThresholds([result, { ...result, clicked: null, outcomes: [{ fetched: 1, leadMs: null }, { fetched: 0, leadMs: null }] }], [0.3, 0.5], 750);
  assert.equal(s03.clicks, 1);
  assert.equal(s03.recall, 1);
  assert.equal(s03.recallUseful, 1);
  assert.equal(s03.precision, 1 / 3);
  assert.equal(s03.wastePerView, 1);
});

/** Курсор летит к ссылке B, задерживается на ней и кликает; ссылка A в стороне. */
function approachTrace(): Trace {
  const steps: Trace['steps'] = [];
  const from = { x: 100, y: 600 };
  const to = { x: 650, y: 410 };
  for (let i = 0; i <= 10; i++) {
    const t = i / 10;
    steps.push({ ts: i * 50, kind: 'pointer', x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t });
  }
  steps.push({ ts: 500, kind: 'link-hover', url: B, phase: 'enter' });
  steps.push({ ts: 650, kind: 'pointer', x: 652, y: 411 });
  steps.push({ ts: 850, kind: 'pointer', x: 653, y: 411 });
  steps.push({ ts: 850, kind: 'link-press', url: B });
  steps.push({ ts: 900, kind: 'link-click', url: B });
  steps.push({ ts: 900, kind: 'link-hover', url: B, phase: 'leave' });
  return {
    id: 'approach',
    pageUrl: PAGE,
    start: 0,
    end: 900,
    steps,
    candidates: [
      { url: A, rect: { x: 100, y: 100, width: 100, height: 20 }, inViewport: true, sameOrigin: true },
      { url: B, rect: { x: 600, y: 400, width: 100, height: 20 }, inViewport: true, sameOrigin: false },
    ],
    clicked: B,
  };
}

test('replay: модель курсора называет цель раньше эвристики наведения', async () => {
  const thresholds = [0.1];
  const hover = await replay([approachTrace()], { predictors: [new HoverHeuristicPredictor()], thresholds });
  const pointer = await replay([approachTrace()], { predictors: [createPointerPredictor()], thresholds });
  const hoverLead = hover.traces[0].outcomes[0].leadMs;
  const pointerLead = pointer.traces[0].outcomes[0].leadMs;
  assert.ok(hoverLead !== null && hoverLead <= 200, `эвристика: ${hoverLead}`);
  assert.ok(pointerLead !== null && pointerLead >= 400, `модель курсора: ${pointerLead}`);
  // Ссылка в стороне от траектории не загружается ни одной из моделей.
  assert.equal(hover.traces[0].outcomes[0].fetched, 1);
  assert.equal(pointer.traces[0].outcomes[0].fetched, 1);
  // Движок зафиксировал переход и решение политики по цели.
  assert.equal(pointer.engine.navigations, 1);
  assert.equal(pointer.engine.hits, 1);
});

test('replay: просмотры не влияют друг на друга, клик закрывает просмотр', async () => {
  const quiet: Trace = { ...approachTrace(), id: 'quiet', steps: [{ ts: 0, kind: 'pointer', x: 900, y: 900 }], end: 5000, clicked: null };
  const result = await replay([approachTrace(), quiet, approachTrace()], { predictors: [new HoverHeuristicPredictor()], thresholds: [0.1] });
  assert.deepEqual(
    result.traces.map((t) => [t.id, t.outcomes[0].fetched]),
    [
      ['approach', 1],
      ['quiet', 0], // наведение из прошлого просмотра не переносится
      ['approach', 1],
    ],
  );
  assert.equal(result.engine.navigations, 2);
  assert.equal(result.engine.hits, 2);
});

test('recallAtWaste: верхняя огибающая с интерполяцией, доминируемые пороги отбрасываются', () => {
  const points = [
    { waste: 0.5, recall: 0.4 },
    { waste: 1.0, recall: 0.6 },
    { waste: 1.2, recall: 0.5 }, // хуже предыдущей при большей цене
    { waste: 2.0, recall: 0.8 },
  ];
  assert.equal(recallAtWaste(points, 0.25), 0.2);
  assert.equal(recallAtWaste(points, 1), 0.6);
  assert.ok(Math.abs(recallAtWaste(points, 1.5) - 0.7) < 1e-9);
  assert.equal(recallAtWaste(points, 10), 0.8); // бюджет больше нужного — лучшая точка
});

test('evaluateTrace + summarizePolicy: загрузки, прогрев соединения и экономия', () => {
  const round = (ts: number, decisions: [string, 'preconnect' | 'prefetch'][]): RoundReport => ({
    ts,
    scored: [],
    decisions: decisions.map(([url, action]) => ({ url, action, probability: 0.5 })),
  });
  const other = 'https://ex.test/other';
  const far = 'https://far.test/x';
  // Соединение с ex.test открыто за 900 мс (через другую ссылку), цель загружена за 200 мс.
  const rounds = [round(100, [[other, 'preconnect'], [far, 'preconnect']]), round(800, [[B, 'prefetch'], [A, 'prefetch']])];
  const r = evaluateTrace({ id: 't', clicked: B, pageUrl: PAGE }, rounds, 1000, [0.5]);
  assert.deepEqual(r.policy, {
    prefetched: 2,
    prefetchWasted: 1,
    preconnected: 2,
    preconnectWasted: 1, // far.test; ex.test — источник цели
    prefetchLeadMs: 200,
    warmLeadMs: 900,
    targetSameOrigin: false,
  });
  const s = summarizePolicy([r]);
  assert.equal(s.prefetchRecallUseful, 0); // 200 мс < 300 мс
  assert.equal(s.warmRecall, 1);
  assert.equal(s.wasteKbPerView, 35 + 2);
  assert.equal(s.savedMsPerClick, 200); // max(min(200, 400), min(900, 100))
});
