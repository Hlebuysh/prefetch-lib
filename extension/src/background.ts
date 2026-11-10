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
  if (details.frameId !== 0 || details.transitionType === 'reload') return;
  const traverse = details.transitionQualifiers.includes('forward_back');
  void onNavigation(details.tabId, details.url, traverse ? 'traverse' : 'load', FRESH_START.has(details.transitionType));
});

// SPA: pushState / replaceState.
chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
  if (details.frameId === 0) void onNavigation(details.tabId, details.url, 'push', false);
});

chrome.tabs.onRemoved.addListener((tabId) => {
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
        dataset.push(message.feedback);
        if (dataset.length > MAX_DATASET) dataset.splice(0, dataset.length - MAX_DATASET);
      }
      scheduleSave();
      return true;
    }
    case 'page-load': {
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
        markovContexts: markov instanceof MarkovPredictor ? markov.size : 0,
      };
      return response;
    }
    case 'export': {
      const response: ExportResponse = {
        exportedAt: new Date().toISOString(),
        settings,
        models: registry.exportState(),
        metrics: stats.metrics,
        loads: stats.loads,
        dataset,
      };
      return response;
    }
    case 'reset': {
      registry.reset();
      stats = { metrics: emptyMetrics(), loads: emptyLoads() };
      dataset = [];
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
