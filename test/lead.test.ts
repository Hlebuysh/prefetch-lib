import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { StoredTrace } from '../extension/src/traces.ts';
import { agreement, collectLeads, distribution, overlapping, quantile, recordedDecisions, summarizeLeads, withPointer } from '../tools/lead.ts';
import { replayField } from '../tools/field-replay.ts';
import { page } from './helpers.ts';
import type { MarkovPredictor } from '../src/predictors/markov.ts';

const A = page('/a');
const B = page('/b');
const C = page('/c');

const view = (over: Partial<StoredTrace>): StoredTrace => ({
  v: 2, doc: 'd', seq: 0, cause: 'load', url: A, trail: [], start: 0, viewport: [1000, 800],
  links: [{ url: B, sameOrigin: true, rect: null }, { url: C, sameOrigin: true, rect: null }],
  steps: [], decisions: [], outcome: { t: 2000, url: B, link: 0, kind: 'click' },
  config: { models: [], combiner: 'max', thrift: 2, dryRun: true, mechanism: 'auto' },
  ...over,
});

test('запас до нажатия и до перехода считается раздельно, поздние решения не отбрасываются', () => {
  const early = view({ steps: [['d', 300, 1], ['d', 1900, 0], ['c', 2000, 0]], decisions: [[500, 0, 'prefetch', 0.5], [600, 1, 'prefetch', 0.5]] });
  const late = view({ seq: 1, steps: [['d', 1900, 0]], decisions: [[1950, 0, 'prefetch', 0.9]] });
  const keyboard = view({ seq: 2, decisions: [[1000, 0, 'prefetch', 0.5], [10, 1, 'preconnect', 0.1]] });
  const views = [early, late, keyboard];
  const s = summarizeLeads(collectLeads(views, recordedDecisions(views)));
  assert.deepEqual([s.navigations, s.prefetches, s.hits, s.withoutPress, s.afterPress], [3, 4, 3, 1, 1]);
  assert.deepEqual(s.toPress.quantiles?.[2], (1400 - 50) / 2);
  assert.deepEqual(s.toOutcome.quantiles?.[2], 1000);
  assert.deepEqual(s.toPress.margins.map((m) => [m.count, m.ofHits]), [[1, 0.5], [1, 0.5], [1, 0.5]]);
  assert.equal(s.toPress.margins[0].ofNavigations, 1 / 3);
});

test('просмотры без вердикта не входят ни в промахи, ни в переходы', () => {
  const lost = view({ outcome: { t: 100, url: null, link: -1, kind: 'unknown' }, decisions: [[10, 0, 'prefetch', 0.5]] });
  const closed = { ...lost, seq: 1, exit: { t: 1, url: null, transition: 'closed', qualifiers: [] } };
  const views = [lost, closed];
  const s = collectLeads(views, recordedDecisions(views));
  assert.deepEqual([s.views, s.excluded, s.prefetches, s.navigations], [1, 1, 1, 0]);
});

test('квантили и пустая выборка', () => {
  assert.equal(quantile([0, 10], 0.25), 2.5);
  assert.equal(quantile([7], 0.9), 7);
  assert.equal(distribution([], 5).quantiles, null);
});

test('перекрытие просмотров и совпадение с полем', () => {
  assert.equal(overlapping([view({}), view({ start: 1000 }), view({ start: 9000 }), view({ start: 99000 })]), 0.25);
  const d = (t: number, url: string) => ({ t, url, action: 'prefetch', probability: 0.5 });
  assert.deepEqual(agreement([[d(1, B), d(2, C)]], [[d(1, B), d(5, C), d(6, A)]]), { recorded: 2, repeated: 3, sameTarget: 2, sameMoment: 1 });
});

test('стенд v1: наведение даёт решение, переоткрытый просмотр молчит первую секунду и помнит наведение', async () => {
  const v1 = (over: Partial<StoredTrace>) =>
    view({ v: 1, doc: undefined, seq: undefined, cause: undefined, url: 'AAAA', origin: 'oooo', env: { saveData: false, visible: true, downlinkMbps: 10 },
      links: [{ url: 'BBBB', origin: 'oooo', sameOrigin: true, rect: [10, 10, 100, 20] }], ...over });
  const first = v1({ steps: [['h', 100, 0, 1], ['d', 950, 0]], outcome: { t: 1000, url: 'BBBB', link: 0 } });
  const again = v1({ start: 1000, outcome: { t: 3000, url: null, link: -1 } });
  const { decisions, views } = await replayField([again, first], { settings: { models: { markov: false, geometry: false, pointer: false, hover: true } } });
  assert.deepEqual(views.map((v) => v.start), [0, 1000]);
  assert.equal(decisions[0].length, 1);
  assert.ok(decisions[0][0].t >= 300 && decisions[0][0].t < 500);
  assert.deepEqual(decisions[1].map((d) => d.t), [1000]);
});

test('клик без подтверждённого перехода считается отдельно, медленная загрузка — нет', () => {
  const dialog = view({ result: 'stayed' });
  const slow = view({ doc: 'e', result: 'stayed' });
  const waiting = view({ doc: 'e', seq: 1, cause: 'reopen', start: 3000, outcome: { t: 500, url: null, link: -1, kind: 'unknown' }, exit: { t: 5, url: B, transition: 'link', qualifiers: [] } });
  const views = [dialog, slow, waiting];
  const s = collectLeads(views, recordedDecisions(views));
  assert.deepEqual([s.navigations, s.unconfirmed, s.excluded, s.ambiguous], [2, 1, 1, 0]);
});

test('стенд начинает с моделей прошлого экспорта и берёт незаписанные переходы из истории вкладки', async () => {
  const quiet = { t: 100, url: null, link: -1, kind: 'unknown' as const };
  const silent = { outcome: quiet, rounds: [], layout: [], elements: [], offsets: [], conditions: [], before: [0, 0] as [number, number] };
  const first = view(silent);
  const afterRedirect = view({ ...silent, doc: 'e', start: 1000, trail: [A, B], url: C });
  const reloaded = view({ ...silent, doc: 'f', start: 2000, trail: [A, B], url: C });
  const reload = { t: 5, url: C, transition: 'reload', qualifiers: [] };
  const initial = { version: 1 as const, predictors: { markov: { order: 2, counts: { [A]: { [C]: 2 } } } } };
  const { registry } = await replayField([first, { ...afterRedirect, exit: reload }, reloaded], { initial });
  const { counts } = (registry.get('markov') as MarkovPredictor).exportState() as { counts: Record<string, Record<string, number>> };
  assert.deepEqual({ ...counts[A] }, { [C]: 2, [B]: 1 });
  assert.deepEqual({ ...counts[B] }, { [C]: 1 });
  assert.deepEqual(initial.predictors.markov.counts, { [A]: { [C]: 2 } });
});

test('документы без движения курсора не входят в показатели, короткий просмотр того же документа — входит', () => {
  const human = view({ steps: [['p', 10, 1, 1], ['p', 20, 2, 2], ['p', 30, 3, 3]], decisions: [[500, 0, 'prefetch', 0.5]] });
  const brief = view({ seq: 1 });
  const robot = view({ doc: 'r', steps: [['p', 10, 5, 5], ['p', 20, 5, 5], ['p', 30, 5, 5]], decisions: [[500, 0, 'prefetch', 0.5]] });
  const views = [human, robot, brief];
  const included = withPointer(views, 3);
  assert.deepEqual([...included], [human, brief]);
  const s = collectLeads(views, recordedDecisions(views), included);
  assert.deepEqual([s.views, s.navigations, s.prefetches, s.hits.length], [2, 2, 1, 1]);
  assert.equal(withPointer(views, 0).size, 3);
});
