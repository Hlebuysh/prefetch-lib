import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExitTracker, type ExitEvent } from '../extension/src/exits.ts';
import type { StoredTrace } from '../extension/src/traces.ts';
import type { RecordedView } from '../src/recording/trace.ts';

function setup() {
  const stored: Partial<StoredTrace>[] = [];
  const tracker = new ExitTracker(async (ref, patch) => void Object.assign(stored[ref.index], patch));
  const trace = (seq: number, start: number, t: number, kind: 'click' | 'navigation' | 'unknown') => {
    const index = stored.push({}) - 1;
    const view = { doc: 'd', seq, start, outcome: { t, url: kind === 'unknown' ? null : 'u', link: -1, kind } } as RecordedView;
    return tracker.onTrace(1, view, Promise.resolve({ chunk: 0, index }));
  };
  const exit = (ts: number, over: Partial<ExitEvent> = {}) => tracker.onExit(1, { ts, url: 'x', transition: 'typed', qualifiers: [], ...over });
  return { stored, tracker, trace, exit };
}

test('ExitTracker: переход находит свой просмотр при любом порядке сообщений', async () => {
  for (const exitFirst of [false, true]) {
    const { stored, trace, exit } = setup();
    if (exitFirst) await exit(1010);
    await trace(0, 0, 1000, 'unknown');
    if (!exitFirst) await exit(1010);
    assert.deepEqual(stored[0].exit, { t: 10, url: 'x', transition: 'typed', qualifiers: [] });
  }
});

test('ExitTracker: загрузка самой страницы не считается уходом с неё', async () => {
  const { stored, trace, exit } = setup();
  await exit(990, { url: 'self' });
  await trace(0, 1000, 500, 'unknown');
  assert.ok(!('exit' in stored[0]));
  await exit(1510, { url: 'next' });
  assert.equal(stored[0].exit?.url, 'next');
});

test('ExitTracker: после клика без перехода уход относится к следующему просмотру', async () => {
  const { stored, tracker, trace, exit } = setup();
  await trace(0, 0, 1000, 'click');
  await tracker.onOpened(1, { ts: 1005, url: 'popup' });
  await tracker.onResult(1, 'd', 0, 'stayed');
  await exit(9000);
  await trace(1, 2000, 7000, 'unknown');
  assert.deepEqual(stored[0], { opened: [{ t: 1005, url: 'popup' }], result: 'stayed' });
  assert.equal(stored[1].exit?.t, 0);
});

test('ExitTracker: SPA-переход подтверждён сам, поздний уход к нему не приписывается', async () => {
  const { stored, tracker, trace, exit } = setup();
  await tracker.onOpened(1, { ts: 300, url: 'tab' });
  await trace(0, 0, 1000, 'navigation');
  await exit(1500);
  assert.deepEqual(stored[0], { opened: [{ t: 300, url: 'tab' }] });
});
