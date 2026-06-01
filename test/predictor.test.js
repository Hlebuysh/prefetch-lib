// Юнит-тесты предиктора (запуск: node --test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TransitionStore } from '../src/storage.js';
import { MarkovPredictor } from '../src/predictor.js';

// Поддельный backend без localStorage (для среды Node).
function memoryBackend() {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
}

test('предиктор ранжирует кандидатов по вероятности', () => {
  const store = new TransitionStore('t', memoryBackend());
  const cfg = { markovOrder: 1, probabilityThreshold: 0.2, maxConcurrentPrefetch: 3 };
  const p = new MarkovPredictor(store, cfg);

  // /a -> /b (3 раза), /a -> /c (1 раз)
  store.record('/a', '/b');
  store.record('/a', '/b');
  store.record('/a', '/b');
  store.record('/a', '/c');

  const res = p.predict(['/a']);
  assert.equal(res[0].url, '/b');
  assert.ok(res[0].probability > res[1].probability);
});

test('кандидаты ниже порога вероятности отсекаются', () => {
  const store = new TransitionStore('t2', memoryBackend());
  const cfg = { markovOrder: 1, probabilityThreshold: 0.5, maxConcurrentPrefetch: 3 };
  const p = new MarkovPredictor(store, cfg);
  store.record('/x', '/y');
  for (let i = 0; i < 3; i++) store.record('/x', '/z'); // /z = 0.75, /y = 0.25
  const res = p.predict(['/x']);
  assert.equal(res.length, 1);
  assert.equal(res[0].url, '/z');
});
