import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TraceStore, type KeyValueArea, type StoredTrace } from '../extension/src/traces.ts';

/** chrome.storage.local в памяти: значения копируются, как при сериализации. */
class FakeArea implements KeyValueArea {
  readonly data = new Map<string, string>();
  writes = 0;
  async get(keys: string | string[]): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const key of Array.isArray(keys) ? keys : [keys]) if (this.data.has(key)) out[key] = JSON.parse(this.data.get(key)!);
    return out;
  }
  async set(items: Record<string, unknown>): Promise<void> {
    this.writes += Object.keys(items).length;
    for (const [key, value] of Object.entries(items)) this.data.set(key, JSON.stringify(value));
  }
  async remove(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.data.delete(key);
  }
}

const trace = (n: number): StoredTrace => ({
  v: 1,
  url: `u${n}`,
  trail: [],
  start: n,
  viewport: [0, 0],
  links: [],
  steps: [],
  decisions: [],
  outcome: { t: 0, url: null, link: -1 },
  config: { models: [], combiner: 'max', thrift: 2, dryRun: true, mechanism: 'auto' },
});

test('TraceStore: порции переживают перезапуск воркера и пишутся только изменённые', async () => {
  const area = new FakeArea();
  const store = new TraceStore(area);
  await store.load();
  for (let i = 0; i < 250; i++) store.add(trace(i));
  await store.save();
  assert.equal(store.size, 250);
  assert.equal(area.data.size, 4); // три порции и оглавление

  // «Перезапуск воркера»: новое хранилище над теми же данными продолжает последнюю порцию.
  const restarted = new TraceStore(area);
  await restarted.load();
  const writesBefore = area.writes;
  restarted.add(trace(250));
  await restarted.save();
  assert.equal(area.writes - writesBefore, 2); // открытая порция и оглавление, а не все записи
  const all = await restarted.all();
  assert.deepEqual(all.map((t) => t.start), Array.from({ length: 251 }, (_, i) => i));
});

test('TraceStore: дополнение записи — и в открытой, и в уже сохранённой порции', async () => {
  const area = new FakeArea();
  const store = new TraceStore(area);
  await store.load();
  const first = store.add(trace(0));
  for (let i = 1; i < 150; i++) store.add(trace(i));
  await store.save();
  const last = store.add(trace(150));
  await store.patch(first, { load: { prefetched: true, prerendered: false, ttfbMs: 5 } }); // закрытая порция
  await store.patch(last, { load: { prefetched: false, prerendered: false, ttfbMs: 300 } }); // открытая
  const all = await store.all();
  assert.equal(all[0].load?.ttfbMs, 5);
  assert.equal(all[150].load?.ttfbMs, 300);
});

test('TraceStore: старые порции вытесняются, очистка удаляет всё', async () => {
  const area = new FakeArea();
  const store = new TraceStore(area, { maxChunks: 2 });
  await store.load();
  for (let i = 0; i < 350; i++) store.add(trace(i));
  await store.save();
  const all = await store.all();
  assert.equal(all.length, 150); // порции 200–299 и 300–349
  assert.equal(all[0].start, 200);
  assert.equal(store.size, 150);
  await store.clear();
  assert.equal(area.data.size, 0);
  assert.equal(store.size, 0);
});

test('TraceStore: одновременные дополнения сохранённой порции не затирают друг друга', async () => {
  const store = new TraceStore(new FakeArea());
  await store.load();
  const ref = store.add(trace(0));
  for (let i = 1; i < 100; i++) store.add(trace(i));
  await store.save();
  await Promise.all([
    store.patch(ref, { result: 'stayed' }),
    store.patch(ref, { exit: { t: 1, url: null, transition: 'closed', qualifiers: [] } }),
  ]);
  const [first] = await store.all();
  assert.equal(first.result, 'stayed');
  assert.equal(first.exit?.transition, 'closed');
});
