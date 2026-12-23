// Фоновый сервис-воркер — «хозяин моделей».
//
// Страницы живут недолго и работают параллельно, поэтому обучение вынесено
// сюда: контент-скрипты получают снимок весов, предсказывают локально и
// присылают размеченную обратную связь, а единственный экземпляр каждой
// модели дообучается и сохраняется в chrome.storage.local. Так несколько
// вкладок не затирают результаты друг друга.

import {
  HedgeCombiner,
  MarkovPredictor,
  anonymizeAddresses,
  anonymizeView,
  emptyMetrics,
  mergeMetrics,
  normalizeUrl,
  summarize,
  type Feedback,
  type MetricsSnapshot,
  type ModelRegistry,
  type StateStore,
  type TelemetryMap,
} from '../../src/index.ts';
import {
  EXPORT_FORMAT,
  KEYS,
  buildRegistry,
  loadSettings,
  type ExportResponse,
  type HelloResponse,
  type LoadStats,
  type Message,
  type Settings,
  type StatsResponse,
} from './shared.ts';
import { ExitTracker } from './exits.ts';
import { TraceStore, type TraceRef } from './traces.ts';

const MAX_TRAIL = 8;
const MAX_DATASET = 500;
const SAVE_DELAY_MS = 2000;

/** Переходы, начатые из адресной строки или закладок, не продолжают цепочку навигации. */
const FRESH_START = new Set(['typed', 'auto_bookmark', 'generated', 'keyword', 'keyword_generated', 'start_page']);

interface Stats {
  metrics: MetricsSnapshot;
  loads: LoadStats;
}

const emptyLoads = (): LoadStats => ({ total: 0, prefetched: 0, prerendered: 0, ttfbSumPrefetched: 0, ttfbSumOther: 0 });

const chromeStore: StateStore = {
  load: async (key) => (await chrome.storage.local.get(key))[key],
  save: (key, value) => chrome.storage.local.set({ [key]: value }),
};

let settings: Settings;
let registry: ModelRegistry;
let stats: Stats = { metrics: emptyMetrics(), loads: emptyLoads() };
let dataset: Feedback[] = [];
/** История по вкладкам: tabId → последние URL, включая текущий. */
let trails: Record<string, string[]> = {};
let saveTimer: ReturnType<typeof setTimeout> | undefined;
const traces = new TraceStore(chrome.storage.local, { prefix: KEYS.traces });
const exits = new ExitTracker(async (ref, patch) => {
  await traces.patch(ref, patch);
  scheduleSave();
});
/** Соль для хешей адресов: случайная, создаётся при установке и не покидает расширение. */
let salt = '';
/** Последний записанный просмотр по вкладкам — ждёт отчёта о загрузке страницы перехода. */
const awaitingLoad = new Map<number, { url: string; ref: Promise<TraceRef> }>();

// Воркер выгружается при простое, поэтому каждое событие сначала ждёт восстановления состояния.
let ready = init();

async function init(): Promise<void> {
  settings = await loadSettings();
  registry = buildRegistry(settings, chromeStore);
  await registry.load();
  const stored = await chrome.storage.local.get([KEYS.stats, KEYS.dataset]);
  const s = stored[KEYS.stats] as Partial<Stats> | undefined;
  stats = { metrics: mergeMetrics(emptyMetrics(), s?.metrics ?? emptyMetrics()), loads: { ...emptyLoads(), ...s?.loads } };
  dataset = (stored[KEYS.dataset] as Feedback[] | undefined) ?? [];
  trails = ((await chrome.storage.session.get(KEYS.trails))[KEYS.trails] as Record<string, string[]> | undefined) ?? {};
  await traces.load();
  salt = ((await chrome.storage.local.get(KEYS.salt))[KEYS.salt] as string | undefined) ?? '';
  if (!salt) {
    salt = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))));
    await chrome.storage.local.set({ [KEYS.salt]: salt });
  }
}

function scheduleSave(): void {
  if (saveTimer !== undefined) return;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    void save();
  }, SAVE_DELAY_MS);
}

async function save(): Promise<void> {
  await registry.save();
  await chrome.storage.local.set({ [KEYS.stats]: stats, [KEYS.dataset]: dataset });
  await traces.save();
}

// Настройки изменены во всплывающем окне — пересобираем реестр, сохранив выученное.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !(KEYS.settings in changes)) return;
  ready = ready.then(async () => {
    await registry.save();
    settings = await loadSettings();
    registry = buildRegistry(settings, chromeStore);
    await registry.load();
  });
});

// ───────────────────────────── Навигация ─────────────────────────────

const hashed = (url: string): Promise<string> => anonymizeAddresses(normalizeUrl(url), salt);

async function onExit(tabId: number, ts: number, url: string | null, transition: string, qualifiers: string[]): Promise<void> {
  await ready;
  if (!settings.collectTraces) return;
  await exits.onExit(tabId, { ts, url: url && /^https?:/.test(url) ? await hashed(url) : null, transition, qualifiers });
}

async function onNavigation(tabId: number, rawUrl: string, type: TelemetryMap['navigation']['type'], fresh: boolean): Promise<void> {
  if (!/^https?:/.test(rawUrl)) return;
  await ready;
  const url = normalizeUrl(rawUrl);
  const key = String(tabId);
  const history = fresh ? [] : (trails[key] ?? []);
  if (history[history.length - 1] === url) return; // перезагрузка или смена фрагмента

  registry.observe({ kind: 'navigation', ts: Date.now(), data: { url, type, trail: history.slice() } });
  trails[key] = [...history, url].slice(-MAX_TRAIL);
  void chrome.storage.session.set({ [KEYS.trails]: trails });
  scheduleSave();
}

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) return;
  if (details.documentLifecycle !== 'prerender') void onExit(details.tabId, details.timeStamp, details.url, details.transitionType, details.transitionQualifiers);
  if (details.transitionType === 'reload') return;
  const traverse = details.transitionQualifiers.includes('forward_back');
  void onNavigation(details.tabId, details.url, traverse ? 'traverse' : 'load', FRESH_START.has(details.transitionType));
});

// SPA: pushState / replaceState.
chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
  if (details.frameId === 0) void onNavigation(details.tabId, details.url, 'push', false);
});

chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  if (!/^https?:/.test(details.url)) return;
  void ready.then(async () => {
    if (settings.collectTraces) await exits.onOpened(details.sourceTabId, { ts: details.timeStamp, url: await hashed(details.url) });
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void onExit(tabId, Date.now(), null, 'closed', []);
  void ready.then(() => {
    delete trails[String(tabId)];
    void chrome.storage.session.set({ [KEYS.trails]: trails });
  });
});

// ───────────────────────────── Сообщения ─────────────────────────────

async function handle(message: Message, sender: chrome.runtime.MessageSender): Promise<unknown> {
  await ready;
  switch (message.type) {
    case 'hello': {
      const response: HelloResponse = {
        settings,
        snapshot: registry.exportState(),
        trail: sender.tab?.id !== undefined ? (trails[String(sender.tab.id)] ?? []) : [],
      };
      return response;
    }
    case 'feedback': {
      registry.learn(message.feedback);
      stats.metrics = mergeMetrics(stats.metrics, message.metrics);
      if (settings.collectDataset) {
        dataset.push(await anonymizeAddresses(message.feedback, salt));
        if (dataset.length > MAX_DATASET) dataset.splice(0, dataset.length - MAX_DATASET);
      }
      scheduleSave();
      return true;
    }
    case 'trace': {
      if (!settings.collectTraces) return false;
      const enabled = Object.entries(settings.models).filter(([, on]) => on).map(([key]) => key);
      const config = { models: enabled, combiner: settings.combiner, thrift: settings.thrift, dryRun: settings.dryRun, mechanism: settings.mechanism, version: chrome.runtime.getManifest().version };
      const ref = anonymizeView(message.view, salt).then((view) => traces.add({ ...view, config }));
      // Ожидание регистрируется до первого await: отчёт новой страницы может прийти раньше, чем закончится хеширование.
      const tabId = sender.tab?.id;
      if (tabId !== undefined && message.view.outcome.url !== null) awaitingLoad.set(tabId, { url: message.view.outcome.url, ref });
      if (tabId !== undefined) await exits.onTrace(tabId, message.view, ref);
      await ref;
      scheduleSave();
      return true;
    }
    case 'trace-result': {
      if (sender.tab?.id !== undefined) await exits.onResult(sender.tab.id, message.doc, message.seq, message.result);
      return true;
    }
    case 'page-load': {
      const tabId = sender.tab?.id;
      const awaiting = tabId === undefined ? undefined : awaitingLoad.get(tabId);
      if (awaiting && tabId !== undefined) {
        awaitingLoad.delete(tabId);
        const { prefetched, prerendered, ttfbMs } = message.report;
        if (awaiting.url === message.report.url) await traces.patch(await awaiting.ref, { load: { prefetched, prerendered, ttfbMs } });
        scheduleSave();
      }
      const { loads } = stats;
      const { prefetched, prerendered, ttfbMs } = message.report;
      loads.total += 1;
      if (prerendered) loads.prerendered += 1;
      if (prefetched || prerendered) {
        loads.prefetched += prefetched ? 1 : 0;
        loads.ttfbSumPrefetched += ttfbMs;
      } else {
        loads.ttfbSumOther += ttfbMs;
      }
      scheduleSave();
      return true;
    }
    case 'stats': {
      const combiner = registry.combiner;
      const markov = registry.get('markov');
      const response: StatsResponse = {
        summary: summarize(stats.metrics),
        loads: stats.loads,
        shares: combiner instanceof HedgeCombiner ? combiner.shares() : undefined,
        datasetSize: dataset.length,
        tracesSize: traces.size,
        markovContexts: markov instanceof MarkovPredictor ? markov.size : 0,
      };
      return response;
    }
    case 'export': {
      const response: ExportResponse = {
        format: EXPORT_FORMAT,
        extensionVersion: chrome.runtime.getManifest().version,
        exportedAt: new Date().toISOString(),
        settings,
        models: registry.exportState(),
        metrics: stats.metrics,
        loads: stats.loads,
        dataset,
        traces: await traces.all(),
      };
      return anonymizeAddresses(response, salt);
    }
    case 'reset': {
      registry.reset();
      stats = { metrics: emptyMetrics(), loads: emptyLoads() };
      dataset = [];
      awaitingLoad.clear();
      exits.clear();
      await traces.clear();
      await save();
      return true;
    }
  }
}

chrome.runtime.onMessage.addListener((message: Message, sender, sendResponse) => {
  // Принимаем сообщения только от частей этого же расширения.
  if (sender.id !== chrome.runtime.id) return false;
  handle(message, sender).then(sendResponse, (error) => {
    console.warn('[webprefetch] ошибка обработки сообщения', error);
    sendResponse(undefined);
  });
  return true; // ответ придёт асинхронно
});
