import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PrefetchEngine } from '../src/core/engine.ts';
import { summarize } from '../src/core/metrics.ts';
import { ModelRegistry } from '../src/core/registry.ts';
import { RecordingExecutor } from '../src/executors/dom.ts';
import { seededRandom } from '../src/ml/math.ts';
import { ThresholdPolicy } from '../src/policy/policy.ts';
import { HoverHeuristicPredictor } from '../src/predictors/hover.ts';
import { MarkovPredictor } from '../src/predictors/markov.ts';
import { MemoryStore } from '../src/storage/stores.ts';
import type { Feedback, LabeledExample, Prediction, PredictionContext, Predictor, Sensor, TelemetryEmit } from '../src/types.ts';
import { FakeClock, page } from './helpers.ts';

const A = page('/a');
const B = page('/b');
const C = page('/c');

function setup(options: { predictors?: Predictor[]; dryRun?: boolean; sensors?: Sensor[]; store?: MemoryStore } = {}) {
  const clock = new FakeClock();
  const executor = new RecordingExecutor();
  const registry = new ModelRegistry({
    predictors: options.predictors ?? [new MarkovPredictor({ minSupport: 1 })],
    store: options.store,
  });
  const engine = new PrefetchEngine({
    registry,
    policy: new ThresholdPolicy(),
    executor,
    sensors: options.sensors,
    clock,
    random: seededRandom(1),
    dryRun: options.dryRun,
  });
  /** Имитация перехода: событие навигации с накопленной историей вкладки. */
  const trail: string[] = [];
  let current: string | undefined;
  const visit = (url: string, dwellMs = 500) => {
    if (current) trail.push(current);
    current = url;
    engine.emit('navigation', { url, type: 'load', trail: trail.slice() });
    clock.advance(dwellMs);
  };
  return { clock, executor, registry, engine, visit };
}

test('движок предзагружает выученный переход и засчитывает попадание', async () => {
  const { engine, executor, visit, clock } = setup({ predictors: [new MarkovPredictor({ minSupport: 1, prior: 2 })] });
  await engine.start();
  const feedback: Feedback[] = [];
  engine.on('feedback', (fb) => feedback.push(fb));

  visit(A);
  visit(B);
  visit(A); // A → B видели один раз: p = 1/3, порог 0.3 пройден
  assert.deepEqual(executor.executed.map((d) => [d.url, d.action]), [[B, 'prefetch']]);

  engine.emit('link-click', { url: B });
  const last = feedback[feedback.length - 1];
  assert.equal(last.outcome.url, B);
  assert.ok(last.examples.markov.some((e) => e.url === B && e.label === 1));

  const summary = summarize(engine.metrics.snapshot());
  assert.equal(summary.hits, 1);
  assert.equal(summary.speculations, 1);
  assert.equal(summary.precision, 1);
  assert.ok(summary.meanLeadMs > 0);
  assert.equal(summary.models.markov.top1Accuracy, 1);

  // Клик уже учтён: последующая навигация не размечает просмотр повторно.
  const count = feedback.length;
  visit(B);
  assert.equal(feedback.length, count);
  clock.advance(1);
});

test('промах: предзагруженная страница не понадобилась', async () => {
  const { engine, visit } = setup({ predictors: [new MarkovPredictor({ minSupport: 1, prior: 2 })] });
  await engine.start();
  visit(A);
  visit(B);
  visit(A); // предзагружена B
  visit(C); // но пользователь ушёл на C
  const summary = summarize(engine.metrics.snapshot());
  assert.equal(summary.speculations, 1);
  assert.equal(summary.hits, 0);
  assert.equal(summary.wasteRatio, 1);
  assert.equal(summary.navigations, 3);
});

test('теневой режим: метрики считаются, загрузок нет', async () => {
  const { engine, executor, visit } = setup({ dryRun: true, predictors: [new MarkovPredictor({ minSupport: 1, prior: 2 })] });
  await engine.start();
  visit(A);
  visit(B);
  visit(A);
  engine.emit('link-click', { url: B });
  assert.deepEqual(executor.executed, []);
  assert.equal(summarize(engine.metrics.snapshot()).hits, 1);
});

test('закрытие страницы без перехода даёт отрицательные примеры и сохраняет состояние', async () => {
  const store = new MemoryStore();
  const { engine, visit } = setup({ store, predictors: [new MarkovPredictor({ minSupport: 1, prior: 2 })] });
  await engine.start();
  const feedback: Feedback[] = [];
  engine.on('feedback', (fb) => feedback.push(fb));
  visit(A);
  visit(B);
  visit(A);
  engine.emit('lifecycle', { phase: 'pagehide' });
  const last = feedback[feedback.length - 1];
  assert.equal(last.outcome.url, null);
  assert.ok(last.examples.markov.every((e) => e.label === 0));

  // Новый реестр с тем же хранилищем поднимает выученное.
  const revived = new ModelRegistry({ predictors: [new MarkovPredictor({ minSupport: 1, prior: 2 })], store });
  await revived.load();
  assert.equal((revived.get('markov') as MarkovPredictor).predict({ history: [A] })[0].url, B);
});

/** Модель-заглушка: всегда называет один URL и запоминает, чему её учили. */
class StubPredictor implements Predictor {
  readonly id: string;
  readonly consumes?: readonly ('pointer' | 'scroll')[];
  learned: LabeledExample[] = [];
  private readonly prediction: Prediction;

  constructor(id: string, prediction: Prediction, consumes?: readonly ('pointer' | 'scroll')[]) {
    this.id = id;
    this.prediction = prediction;
    this.consumes = consumes;
  }

  predict(_ctx: PredictionContext): Prediction[] {
    return [this.prediction];
  }

  learn(examples: LabeledExample[]): void {
    this.learned.push(...examples);
  }

  exportState(): unknown {
    return { learned: this.learned.length };
  }
}

test('обратная связь возвращает модели её признаки с метками', async () => {
  const stub = new StubPredictor('stub', { url: B, probability: 0.9, features: [1, 2, 3] });
  const { engine, visit, executor } = setup({ predictors: [stub] });
  await engine.start();
  visit(A);
  assert.deepEqual(executor.executed.map((d) => d.action), ['prefetch']); // prerender по умолчанию запрещён
  visit(C);
  const forB = stub.learned.filter((e) => e.url === B);
  assert.ok(forB.length > 0);
  assert.ok(forB.every((e) => e.label === 0 && e.features?.join() === '1,2,3'));
  // Фактический переход модель не назвала — это промах с нулевой вероятностью.
  assert.ok(stub.learned.some((e) => e.url === C && e.label === 1 && e.probability === 0));
});

test('ошибка одной модели не останавливает конвейер', async () => {
  const broken: Predictor = {
    id: 'broken',
    predict() {
      throw new Error('сбой модели');
    },
  };
  const stub = new StubPredictor('stub', { url: B, probability: 0.9 });
  const { engine, visit, executor } = setup({ predictors: [broken, stub] });
  const warn = console.warn;
  console.warn = () => {};
  try {
    await engine.start();
    visit(A);
  } finally {
    console.warn = warn;
  }
  assert.equal(executor.executed.length, 1);
});

test('сенсоры включаются только при наличии модели-потребителя', async () => {
  const started: string[] = [];
  const sensor = (id: string, kind: 'pointer' | 'scroll' | 'navigation'): Sensor => ({
    id,
    produces: [kind],
    start(_emit: TelemetryEmit) {
      started.push(`+${id}`);
    },
    stop() {
      started.push(`-${id}`);
    },
  });
  const { engine, registry } = setup({
    predictors: [new StubPredictor('p', { url: B, probability: 0.1 }, ['pointer'])],
    sensors: [sensor('nav', 'navigation'), sensor('ptr', 'pointer'), sensor('scr', 'scroll')],
  });
  await engine.start();
  assert.deepEqual(started, ['+nav', '+ptr']);

  // Горячая замена состава моделей: появился потребитель прокрутки, исчез потребитель курсора.
  registry.unregister('p');
  registry.register(new StubPredictor('s', { url: B, probability: 0.1 }, ['scroll']));
  engine.syncSensors();
  assert.deepEqual(started, ['+nav', '+ptr', '-ptr', '+scr']);
});

test('реестр: замена модели и сохранение состояния отключённой', () => {
  const registry = new ModelRegistry({ predictors: [new MarkovPredictor()] });
  (registry.get('markov') as MarkovPredictor).learnTransition([A], B);

  // Состояние переживает снятие и повторную регистрацию модели с тем же id.
  registry.unregister('markov');
  assert.equal(registry.list().length, 0);
  registry.register(new MarkovPredictor());
  assert.equal((registry.get('markov') as MarkovPredictor).size, 1);

  // replace без keepState начинает с чистого листа.
  registry.replace(new MarkovPredictor({ order: 3 }));
  assert.equal((registry.get('markov') as MarkovPredictor).size, 0);

  assert.throws(() => registry.register(new MarkovPredictor()), /уже зарегистрирована/);

  registry.setEnabled('markov', false);
  assert.equal(registry.requiredTelemetry().size, 0);
});

test('нажатие с предыдущего экрана не порождает решение на новом', async () => {
  const { engine, executor, visit, clock } = setup({ predictors: [new HoverHeuristicPredictor()] });
  await engine.start();

  visit(A);
  engine.emit('link-press', { url: C });
  visit(B, 2000);
  assert.equal(executor.executed.length, 0);

  engine.emit('link-press', { url: C });
  clock.advance(200);
  assert.deepEqual(executor.executed.map((d) => d.url), [C]);
});

test('ссылка, по которой ушли с экрана, не предлагается до нового взаимодействия', async () => {
  // Модель курсора в упрощённом виде: указатель всё ещё над старой ссылкой.
  const cursor: Predictor = { id: 'cursor', predict: () => [{ url: C, probability: 0.9 }] };
  for (const [kind, data] of [
    ['link-hover', { url: C, phase: 'enter' }],
    ['link-press', { url: C }],
  ] as const) {
    const { engine, executor, visit, clock } = setup({ predictors: [cursor] });
    await engine.start();
    visit(A);
    executor.executed.length = 0;
    engine.emit('link-press', { url: C });
    visit(page('/redirect'), 50); // промежуточный адрес, затем replace
    visit(B, 2000);
    assert.equal(executor.executed.length, 0, kind);

    engine.emit(kind, data);
    clock.advance(300);
    assert.deepEqual(executor.executed.map((d) => d.url), [C], kind);
  }
});

test('клик без перехода: нажатие перед переоткрытием просмотра не теряется', async () => {
  const { engine, executor, visit, clock } = setup({ predictors: [new HoverHeuristicPredictor()] });
  await engine.start();
  visit(A);
  engine.emit('link-click', { url: B });
  clock.advance(950);
  engine.emit('link-press', { url: C });
  clock.advance(500);
  assert.deepEqual(executor.executed.map((d) => d.url), [C]);
});

test('быстрый возврат на ту же страницу: нажатие, которым ушли, не предлагается', async () => {
  const { engine, executor, clock } = setup({ predictors: [new HoverHeuristicPredictor()] });
  await engine.start();
  engine.emit('navigation', { url: A, type: 'load', trail: [] });
  engine.emit('link-press', { url: C });
  engine.emit('link-click', { url: C });
  engine.emit('lifecycle', { phase: 'pagehide' });
  clock.advance(400);
  executor.executed.length = 0;
  engine.emit('navigation', { url: A, type: 'traverse', trail: [] });
  clock.advance(2000);
  assert.equal(executor.executed.length, 0);
});
