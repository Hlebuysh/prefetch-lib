// Фоновый сервис-воркер расширения.
//
// Исполняет ядро библиотеки (extension/lib — копия src, см. tools/build.js):
// модель переменного порядка обучается на навигации всех вкладок, отбор
// кандидатов идёт по критерию полезности с учётом сетевого контекста,
// присланного страницей. Content-скрипт только применяет готовое решение.

import { DEFAULT_CONFIG } from './lib/config.js';
import { TransitionStore } from './lib/storage.js';
import { VariableOrderPredictor } from './lib/vom.js';
import { UtilitySelector, ResourceSizeModel } from './lib/utility.js';

const STORAGE_KEY = DEFAULT_CONFIG.storageKey;
const SIZES_KEY = 'webprefetch.sizes';
const PERSIST_DEBOUNCE_MS = 2000;

// TransitionStore работает синхронно, а chrome.storage — асинхронно, поэтому
// состояние держится в памяти воркера и выгружается с задержкой. Воркер может
// быть выгружен браузером в любой момент, отсюда и небольшой интервал.
class ChromeBackend {
  constructor() {
    this.cache = new Map();
    this.timer = null;
  }

  async load(keys) {
    const data = await chrome.storage.local.get(keys);
    for (const k of keys) if (data[k] != null) this.cache.set(k, data[k]);
  }

  getItem(key) {
    return this.cache.get(key) ?? null;
  }

  setItem(key, value) {
    this.cache.set(key, value);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      chrome.storage.local.set(Object.fromEntries(this.cache));
    }, PERSIST_DEBOUNCE_MS);
  }
}

const backend = new ChromeBackend();
const historyByTab = new Map();
let core = null;

async function ready() {
  if (core) return core;
  await backend.load([STORAGE_KEY, SIZES_KEY]);
  const config = { ...DEFAULT_CONFIG };
  const store = new TransitionStore(STORAGE_KEY, backend);
  const sizeModel = new ResourceSizeModel(config.defaultResourceBytes);
  for (const [url, bytes] of JSON.parse(backend.getItem(SIZES_KEY) || '[]')) {
    sizeModel.observe(url, bytes);
  }
  core = {
    config,
    store,
    sizeModel,
    predictor: new VariableOrderPredictor(store, config),
    selector: new UtilitySelector(config, sizeModel),
  };
  return core;
}

function normalize(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}

// Обучение модели на реальных переходах между страницами.
chrome.webNavigation.onCommitted.addListener(async (details) => {
  if (details.frameId !== 0) return; // только основной фрейм
  const { predictor, config } = await ready();
  const to = normalize(details.url);
  const history = historyByTab.get(details.tabId) || [];
  if (history.length && history[history.length - 1] !== to) {
    predictor.learn(history, to);
  }
  history.push(to);
  historyByTab.set(details.tabId, history.slice(-(config.markovOrder + 1)));
});

chrome.tabs.onRemoved.addListener((tabId) => historyByTab.delete(tabId));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'predict') {
    ready().then(({ predictor, selector }) => {
      const history = historyByTab.get(sender.tab?.id) || [normalize(msg.url)];
      const { candidates, order, confidence } = predictor.distribution(history);
      sendResponse({ candidates: selector.select(candidates, msg.net), order, confidence });
    });
    return true; // асинхронный ответ
  }

  if (msg.type === 'observeSize') {
    ready().then(({ sizeModel }) => {
      sizeModel.observe(normalize(msg.url), msg.bytes);
      backend.setItem(SIZES_KEY, JSON.stringify(
        [...sizeModel.stats].map(([url, s]) => [url, s.sum / s.n])
      ));
    });
    return false;
  }

  if (msg.type === 'stats') {
    ready().then(({ store, sizeModel }) => {
      const transitions = store.transitions;
      sendResponse({
        states: Object.keys(transitions).length,
        edges: Object.values(transitions).reduce((n, m) => n + Object.keys(m).length, 0),
        sized: sizeModel.stats.size,
      });
    });
    return true;
  }
});
