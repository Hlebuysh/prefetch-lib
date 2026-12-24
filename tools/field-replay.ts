// Стенд для собственных записей расширения: те же модели, политика и движок, что
// в сборке, но из модулей src/. Записи v1 и v2 принимаются вместе и дают
// одинаковый результат — решения каждого просмотра.

import type { ModelRegistry, Policy } from '../src/index.ts';
import { seededRandom, type Feedback } from '../src/index.ts';
import { DEFAULT_SETTINGS, buildPolicy, buildRegistry, documentSeed, type Settings } from '../extension/src/shared.ts';
import type { StoredTrace } from '../extension/src/traces.ts';
import { replayV1 } from './v1-replay.ts';
import { DocumentPlayer, addressBook, type ReplayedDecision } from './view-replay.ts';

export interface FieldReplayOptions {
  settings?: Partial<Settings>;
  /** Заменить политику, например для подбора порога. */
  policy?: Policy;
  seed?: number;
  /** Параметры только для v1, см. `V1ReplayOptions`. */
  seedPerView?: boolean;
  contextMs?: number;
  reopenMs?: number;
}

export interface FieldReplayResult {
  /** Просмотры по времени начала и решения для каждого. */
  views: StoredTrace[];
  decisions: ReplayedDecision[][];
  /** Просмотры v2, перед которыми потеряна запись того же документа. */
  inexact: number;
  registry: ModelRegistry;
}

export async function replayField(traces: readonly StoredTrace[], options: FieldReplayOptions = {}): Promise<FieldReplayResult> {
  const settings: Settings = { ...DEFAULT_SETTINGS, ...options.settings };
  const policy = options.policy ?? buildPolicy(settings);
  const registry = buildRegistry(settings);
  const views = [...traces].sort((a, b) => a.start - b.start);
  const old = views.filter((v) => v.v === 1);
  const { seed = 1, seedPerView = true, contextMs = 1000, reopenMs = 1000 } = options;

  const byView = new Map<StoredTrace, ReplayedDecision[]>();
  replayV1(old, { registry, policy, seed, seedPerView, contextMs, reopenMs }).forEach((d, i) => byView.set(old[i], d));
  const inexact = await replayV2(views.filter((v) => v.v === 2), settings, policy, registry, byView);
  return { views, decisions: views.map((v) => byView.get(v)!), inexact, registry };
}

/**
 * Схема расширения: документ получает снимок моделей при загрузке и дальше учится
 * сам, а главные модели воркера учатся на завершённых просмотрах. Поэтому просмотр
 * влияет на другие вкладки, только когда закончился.
 */
async function replayV2(
  views: readonly StoredTrace[],
  settings: Settings,
  policy: Policy,
  master: ModelRegistry,
  out: Map<StoredTrace, ReplayedDecision[]>,
): Promise<number> {
  const address = addressBook(views);
  const events = views
    .flatMap((view) => [
      { at: view.start, order: 1, view, end: false },
      { at: view.start + view.outcome.t, order: 0, view, end: true },
    ])
    // Уход со страницы раньше открытия следующей в ту же миллисекунду; у мгновенного просмотра начало первым.
    .sort((a, b) => a.at - b.at || (a.view === b.view ? Number(a.end) - Number(b.end) : a.order - b.order));

  const documents = new Map<string, DocumentPlayer>();
  let inexact = 0;
  for (const { view, end } of events) {
    const doc = view.doc!;
    if (!end) {
      if (view.cause !== 'reopen') {
        master.observe({ kind: 'navigation', ts: view.start, data: { url: address(view.url), type: view.cause ?? 'load', trail: view.trail.map(address) } });
      }
      if (documents.has(doc)) continue;
      const registry = buildRegistry(settings);
      registry.importState(structuredClone(master.exportState()));
      const onFeedback = (feedback: Feedback): void => master.learn(feedback);
      documents.set(doc, new DocumentPlayer(address, { registry, policy, random: seededRandom(documentSeed(doc)), onFeedback }));
      continue;
    }
    const { decisions, exact } = await documents.get(doc)!.play(view);
    out.set(view, decisions);
    if (!exact) inexact += 1;
  }
  for (const player of documents.values()) player.stop();
  return inexact;
}
