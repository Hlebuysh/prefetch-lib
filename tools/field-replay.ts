// Стенд для собственных записей расширения: те же модели, политика и движок, что
// в сборке, но из модулей src/. Записи v1 и v2 принимаются вместе и дают
// одинаковый результат — решения каждого просмотра.

import type { ModelRegistry, Policy, RegistrySnapshot } from '../src/index.ts';
import { seededRandom, type Feedback } from '../src/index.ts';
import { DEFAULT_SETTINGS, FRESH_START, MAX_TRAIL, buildPolicy, buildRegistry, documentSeed, type Settings } from '../extension/src/shared.ts';
import type { StoredTrace } from '../extension/src/traces.ts';
import { replayV1 } from './v1-replay.ts';
import { DocumentPlayer, addressBook, type ReplayedDecision } from './view-replay.ts';

const RELOAD_MS = 30_000;

export interface FieldReplayOptions {
  settings?: Partial<Settings>;
  /** Модели из более раннего экспорта: запись могла начаться с уже обученными. */
  initial?: RegistrySnapshot;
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
  if (options.initial) registry.importState(withAddresses(options.initial, addressBook(views)));
  const old = views.filter((v) => v.v === 1);
  const { seed = 1, seedPerView = true, contextMs = 1000, reopenMs = 1000 } = options;

  const byView = new Map<StoredTrace, ReplayedDecision[]>();
  replayV1(old, { registry, policy, seed, seedPerView, contextMs, reopenMs }).forEach((d, i) => byView.set(old[i], d));
  const inexact = await replayV2(views.filter((v) => v.v === 2), settings, policy, registry, byView);
  return { views, decisions: views.map((v) => byView.get(v)!), inexact, registry };
}

/** Сколько первых адресов `trail` продолжают конец `history`. */
function overlap(history: readonly string[], trail: readonly string[]): number {
  for (let n = Math.min(history.length, trail.length); n > 0; n--) {
    if (trail.slice(0, n).every((url, i) => url === history[history.length - n + i])) return n;
  }
  return 0;
}

/** В экспорте адреса марковской модели — хеши, а стенд работает с условными адресами. */
function withAddresses(state: RegistrySnapshot, address: (hash: string) => string): RegistrySnapshot {
  const copy = structuredClone(state);
  const markov = copy.predictors.markov as { counts: Record<string, Record<string, number>> } | undefined;
  if (markov) {
    markov.counts = Object.fromEntries(
      Object.entries(markov.counts).map(([context, next]) => [
        context.split('\n').map(address).join('\n'),
        Object.fromEntries(Object.entries(next).map(([url, n]) => [address(url), n])),
      ]),
    );
  }
  return copy;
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

  /**
   * Воркер наблюдает переходы сам и по своим правилам: любую смену адреса внутри
   * документа, в том числе replace и «назад», он считает обычным переходом, а
   * перезагрузку пропускает.
   */
  const histories = new Map<string, string[]>();
  const reloads = new Map<string, number>();
  /** Страницы, с которых ушли кнопкой «назад» или «вперёд»: адрес назначения → история вкладки. */
  const returns = new Map<string, string[]>();
  const observeAsWorker = (view: StoredTrace): void => {
    if (view.cause === 'reopen') return;
    const inside = histories.get(view.doc!);
    const restored = inside && view.steps.some((s) => s[0] === 'l' && s[2] === 'pagehide' && s[1] < 0);
    const history = (restored && returns.get(view.url)) || (inside ?? view.trail);
    const reloaded = !inside && view.start - (reloads.get(view.url) ?? -Infinity) < RELOAD_MS;
    if (!inside) {
      // Мгновенные перенаправления и частые смены адреса видит только воркер; они остаются в истории вкладки.
      const known = Math.max(0, ...[...histories.values()].map((h) => overlap(h, [...view.trail, view.url])));
      for (let i = known; known > 0 && i < view.trail.length; i++) {
        master.observe({ kind: 'navigation', ts: view.start, data: { url: address(view.trail[i]), type: 'load', trail: view.trail.slice(0, i).map(address) } });
      }
    }
    if (!reloaded && history[history.length - 1] !== view.url) {
      const type = !inside ? 'load' : restored ? 'traverse' : 'push';
      master.observe({ kind: 'navigation', ts: view.start, data: { url: address(view.url), type, trail: history.map(address) } });
    }
    histories.set(view.doc!, history[history.length - 1] === view.url ? history : [...history, view.url].slice(-MAX_TRAIL));
  };

  const documents = new Map<string, DocumentPlayer>();
  let inexact = 0;
  for (const { view, end } of events) {
    const doc = view.doc!;
    if (!end) {
      observeAsWorker(view);
      if (documents.has(doc)) continue;
      const registry = buildRegistry(settings);
      registry.importState(structuredClone(master.exportState()));
      const onFeedback = (feedback: Feedback): void => master.learn(feedback);
      documents.set(doc, new DocumentPlayer(address, { registry, policy, random: seededRandom(documentSeed(doc)), onFeedback }));
      continue;
    }
    const { decisions, exact } = await documents.get(doc)!.play(view);
    out.set(view, decisions);
    if (view.exit?.url && view.exit.qualifiers.includes('forward_back')) {
      returns.set(view.exit.url, FRESH_START.has(view.exit.transition) ? [] : histories.get(doc)!);
    }
    if (view.exit?.transition === 'reload') reloads.set(view.url, view.start + view.outcome.t);
    if (!exact) inexact += 1;
  }
  for (const player of documents.values()) player.stop();
  return inexact;
}
