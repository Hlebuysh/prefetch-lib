// Контент-скрипт — исполнение на странице.
//
// Здесь работает тот же движок, что и при встраивании библиотеки в сайт:
// сенсоры, предсказание по снимку весов, политика и Speculation Rules.
// Отличия от библиотечного режима — два:
//   1) веса и история вкладки приходят из фонового воркера, а не из localStorage;
//   2) обратная связь уходит в воркер, где дообучаются «главные» модели.

import {
  DomExecutor,
  DomLinkSource,
  PrefetchEngine,
  UtilityPolicy,
  browserEnvironment,
  defaultSensors,
} from '../../src/index.ts';
import { buildRegistry, type HelloResponse, type Message, type PageLoadReport } from './shared.ts';

function send(message: Message): void {
  // Воркер мог быть перезапущен, а страница — уже выгружаться: потеря сообщения не критична.
  chrome.runtime.sendMessage(message).catch(() => {});
}

function reportPageLoad(): void {
  const nav = performance.getEntriesByType('navigation')[0] as
    | (PerformanceNavigationTiming & { deliveryType?: string; activationStart?: number })
    | undefined;
  if (!nav) return;
  const activation = nav.activationStart ?? 0;
  const report: PageLoadReport = {
    prefetched: nav.deliveryType === 'navigational-prefetch',
    prerendered: activation > 0,
    // Для заранее отрисованной страницы отсчёт идёт от момента активации.
    ttfbMs: Math.max(0, nav.responseStart - activation),
  };
  send({ type: 'page-load', report });
}

async function main(): Promise<void> {
  const hello = (await chrome.runtime.sendMessage({ type: 'hello' } satisfies Message)) as HelloResponse | undefined;
  reportPageLoad();
  if (!hello?.settings.enabled) return;
  const { settings } = hello;

  // Реестр без хранилища: состояние — снимок из воркера, локальное обучение
  // действует до конца жизни документа (полезно в SPA).
  const registry = buildRegistry(settings);
  registry.importState(hello.snapshot);

  const engine = new PrefetchEngine({
    registry,
    policy: new UtilityPolicy({
      thrift: settings.thrift,
      actions: settings.allowPrerender ? ['preconnect', 'prefetch', 'prerender'] : ['preconnect', 'prefetch'],
    }),
    executor: new DomExecutor({ mode: settings.mechanism }),
    sensors: defaultSensors({ trail: hello.trail, persist: false }),
    candidates: new DomLinkSource(),
    environment: browserEnvironment,
    viewport: () => ({ width: innerWidth, height: innerHeight }),
    dryRun: settings.dryRun,
  });

  engine.on('feedback', (feedback) => send({ type: 'feedback', feedback, metrics: engine.metrics.drain() }));
  await engine.start();
}

// Страница, отрисовываемая заранее, не должна собирать телеметрию и сама запускать спекуляции.
const doc = document as Document & { prerendering?: boolean };
if (doc.prerendering) document.addEventListener('prerenderingchange', () => void main(), { once: true });
else void main();
