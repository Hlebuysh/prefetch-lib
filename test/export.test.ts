import { test } from 'node:test';
import assert from 'node:assert/strict';
import { anonymizeAddresses, anonymizeView, type RecordedView } from '../src/recording/trace.ts';
import { normalizeUrl } from '../src/core/url.ts';
import type { ExportResponse } from '../extension/src/shared.ts';

const MARKER = 'CANARY-7f3a';
const url = (path: string): string => normalizeUrl(`https://${MARKER}.test/${path}?token=${MARKER}`);
const A = url('a');
const B = url('b');
const SALT = `соль-${MARKER}`;

test('anonymizeAddresses: ключи и значения, те же хеши, что в записях; остальное не меняется', async () => {
  const view: RecordedView = {
    v: 1, url: A, trail: [B], start: 0, viewport: [0, 0], links: [], steps: [], decisions: [], outcome: { t: 1, url: null, link: -1 },
  };
  const hashed = await anonymizeView(view, SALT);
  const source = { counts: { [`${B}\n${A}`]: { [A]: 2 } }, w: [0.5, 1], text: 'https', none: null };
  const x = await anonymizeAddresses(source, SALT);
  assert.deepEqual(x, { counts: { [`${hashed.trail[0]}\n${hashed.url}`]: { [hashed.url]: 2 } }, w: [0.5, 1], text: 'https', none: null });
  assert.deepEqual(await anonymizeAddresses(x, SALT), x);
});

test('экспорт расширения: контрольной строки и соли нет ни в одном разделе, в том числе из старого хранилища', async () => {
  const example = { url: B, probability: 0.5, label: 1 as const, weight: 1 };
  const feedback = {
    outcome: { pageUrl: A, url: B, ts: 1 },
    examples: { hover: [{ ...example, leadMs: 5 }] },
    combined: [{ ...example, contributions: { hover: 0.5 } }],
  };
  const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
  const local: Record<string, unknown> = {
    'webprefetch.settings': { collectDataset: true, collectTraces: true },
    'webprefetch.salt': SALT,
    'webprefetch.dataset': [feedback],
    'webprefetch.models': {
      version: 1,
      predictors: { markov: { order: 2, counts: { [A]: { [B]: 3 }, [`${B}\n${A}`]: { [B]: 1 } } }, retired: { seen: { [A]: [B] } } },
    },
  };
  const area = (data: Record<string, unknown>) => ({
    get: async (keys: string | string[]) => clone(Object.fromEntries([keys].flat().filter((k) => k in data).map((k) => [k, data[k]]))),
    set: async (items: Record<string, unknown>) => void Object.assign(data, clone(items)),
    remove: async (keys: string | string[]) => [keys].flat().forEach((k) => delete data[k]),
  });
  const event = { addListener() {} };
  type Handler = (details: Record<string, unknown>) => void;
  let committed!: Handler;
  let created!: Handler;
  type Listener = (message: unknown, sender: unknown, reply: (x: unknown) => void) => boolean;
  let listener!: Listener;
  const g = globalThis as unknown as { chrome?: unknown };
  g.chrome = {
    storage: { local: area(local), session: area({}), onChanged: event },
    webNavigation: { onCommitted: { addListener: (fn: Handler) => (committed = fn) }, onHistoryStateUpdated: event, onCreatedNavigationTarget: { addListener: (fn: Handler) => (created = fn) } },
    tabs: { onRemoved: event },
    runtime: { id: 'self', getManifest: () => ({ version: '9.9.9' }), onMessage: { addListener: (fn: Listener) => (listener = fn) } },
  };
  const sent = (message: unknown) => new Promise<unknown>((reply) => listener(message, { id: 'self', tab: { id: 1 } }, reply));
  try {
    await import('../extension/src/background.ts');
    const { emptyMetrics } = await import('../src/core/metrics.ts');
    await sent({ type: 'feedback', feedback, metrics: emptyMetrics() });
    await sent({
      type: 'trace',
      view: { v: 1, url: A, trail: [B], start: 0, viewport: [0, 0], links: [{ url: B, sameOrigin: true, rect: null }], steps: [], decisions: [], outcome: { t: 1, url: B, link: 0 } },
    });
    created({ sourceTabId: 1, url: B, timeStamp: 1 });
    committed({ tabId: 1, frameId: 0, url: B, timeStamp: 5, transitionType: 'link', transitionQualifiers: [] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const data = (await sent({ type: 'export' })) as ExportResponse;

    assert.equal(data.format, 2);
    assert.equal(data.extensionVersion, '9.9.9');
    assert.ok(!JSON.stringify(data).toLowerCase().includes(MARKER.toLowerCase()));
    assert.equal(data.dataset.length, 2);
    const { markov, retired } = data.models.predictors as { markov: { counts: Record<string, Record<string, number>> }; retired: unknown };
    assert.ok(retired);
    const [trace] = data.traces;
    assert.equal(markov.counts[trace.url][trace.outcome.url!], 3);
    assert.deepEqual(trace.exit, { t: 4, url: trace.outcome.url, transition: 'link', qualifiers: [] });
    assert.deepEqual(trace.opened, [{ t: 1, url: trace.outcome.url }]);
    assert.equal(trace.config.version, '9.9.9');

    // Рабочее состояние не обезличивается: модели нужны настоящие адреса.
    const hello = (await sent({ type: 'hello' })) as { snapshot: { predictors: { markov: { counts: Record<string, unknown> } } } };
    assert.ok(A in hello.snapshot.predictors.markov.counts);

    // Примеры обезличиваются ещё до записи на диск.
    await new Promise((resolve) => setTimeout(resolve, 2100));
    const chunks = Object.entries(local).filter(([key]) => key.startsWith('webprefetch.traces'));
    assert.ok(chunks.length >= 2 && !JSON.stringify(chunks).includes(MARKER));
    const saved = local['webprefetch.dataset'] as unknown[];
    assert.ok(JSON.stringify(saved[0]).includes(MARKER) && !JSON.stringify(saved[1]).includes(MARKER));
  } finally {
    delete g.chrome;
  }
});
