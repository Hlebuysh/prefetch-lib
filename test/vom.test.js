// Тесты модели переменного порядка (запуск: node --test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TransitionStore } from '../src/storage.js';
import { VariableOrderPredictor } from '../src/vom.js';

function store() {
  const m = new Map();
  return new TransitionStore('vom', {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => m.set(k, v),
  }, { autoPersist: false });
}

const config = (over = {}) => ({
  markovOrder: 3,
  minSupport: 2,
  blend: 'backoff',
  interpolationAlpha: 2,
  probabilityThreshold: 0.2,
  maxConcurrentPrefetch: 3,
  ...over,
});

function train(predictor, sessions) {
  for (const s of sessions) {
    for (let i = 1; i < s.length; i++) predictor.learn(s.slice(0, i), s[i]);
  }
}

test('один переход обучает контексты всех порядков сразу', () => {
  const s = store();
  const p = new VariableOrderPredictor(s, config());
  p.learn(['/a', '/b'], '/c');
  assert.equal(s.support('/a > /b'), 1);
  assert.equal(s.support('/b'), 1);
  assert.equal(s.support(''), 1); // безусловное распределение
});

test('отступ выбирает длинный контекст, когда его поддержка достаточна', () => {
  const s = store();
  const p = new VariableOrderPredictor(s, config());
  train(p, [
    ['/', '/a', '/b'],
    ['/', '/a', '/b'],
    ['/x', '/a', '/c'],
  ]);
  const d = p.distribution(['/', '/a']);
  assert.equal(d.order, 2);
  assert.equal(d.candidates[0].url, '/b');
});

test('отступ падает на младший порядок при разреженном контексте', () => {
  const s = store();
  const p = new VariableOrderPredictor(s, config({ minSupport: 5 }));
  train(p, [
    ['/', '/a', '/b'],
    ['/', '/a', '/b'],
    ['/z', '/a', '/b'],
    ['/z', '/a', '/b'],
    ['/z', '/a', '/c'],
  ]);
  // Контекст '/ > /a' наблюдался дважды — ниже minSupport, берётся '/a'.
  assert.equal(p.distribution(['/', '/a']).order, 1);
});

test('модель переменного порядка различает контексты, неразличимые для 1-го порядка', () => {
  const s = store();
  const p = new VariableOrderPredictor(s, config());
  train(p, [
    ['/list', '/item', '/checkout'],
    ['/list', '/item', '/checkout'],
    ['/list', '/item', '/checkout'],
    ['/search', '/item', '/back'],
    ['/search', '/item', '/back'],
    ['/search', '/item', '/back'],
  ]);
  assert.equal(p.distribution(['/list', '/item']).candidates[0].url, '/checkout');
  assert.equal(p.distribution(['/search', '/item']).candidates[0].url, '/back');
});

test('сглаживание даёт корректное распределение и не теряет редкие исходы', () => {
  const s = store();
  const p = new VariableOrderPredictor(s, config({ blend: 'interpolate' }));
  train(p, [
    ['/', '/a', '/b'],
    ['/', '/a', '/b'],
    ['/', '/a', '/c'],
    ['/q', '/a', '/d'],
  ]);
  const d = p.distribution(['/', '/a']);
  const sum = d.candidates.reduce((acc, c) => acc + c.probability, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9, `сумма вероятностей = ${sum}`);
  // '/d' не встречался в контексте '/ > /a', но известен из младшего порядка.
  assert.ok(d.candidates.some((c) => c.url === '/d'));
  assert.equal(d.candidates[0].url, '/b');
});

test('на пустой истории модель опирается на популярность', () => {
  const s = store();
  const p = new VariableOrderPredictor(s, config());
  train(p, [['/a', '/hot'], ['/b', '/hot'], ['/c', '/cold']]);
  const d = p.distribution([]);
  assert.equal(d.order, 0);
  assert.equal(d.candidates[0].url, '/hot');
});

test('неизвестное состояние не приводит к предсказанию из ничего', () => {
  const s = store();
  const p = new VariableOrderPredictor(s, config());
  assert.deepEqual(p.distribution(['/unknown']).candidates, []);
  assert.equal(p.distribution(['/unknown']).order, -1);
});
