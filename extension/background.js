// Фоновый сервис-воркер расширения.
// Централизованно хранит статистику переходов (chrome.storage.local) и
// агрегирует данные навигации по всем вкладкам через webNavigation API.
// Это серверо-подобный слой: модель обучается на всех сессиях браузера,
// а content.js получает уже готовые предсказания.

const STORAGE_KEY = 'webprefetch.transitions';
const lastUrlByTab = new Map();

function normalize(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}

async function getTransitions() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  return data[STORAGE_KEY] || {};
}

async function recordTransition(from, to) {
  const t = await getTransitions();
  if (!t[from]) t[from] = {};
  t[from][to] = (t[from][to] || 0) + 1;
  await chrome.storage.local.set({ [STORAGE_KEY]: t });
}

// Обучение модели на реальных переходах между страницами.
chrome.webNavigation.onCommitted.addListener(async (details) => {
  if (details.frameId !== 0) return; // только основной фрейм
  const to = normalize(details.url);
  const from = lastUrlByTab.get(details.tabId);
  if (from && from !== to) await recordTransition(from, to);
  lastUrlByTab.set(details.tabId, to);
});

chrome.tabs.onRemoved.addListener((tabId) => lastUrlByTab.delete(tabId));

// Запрос предсказаний от content-скрипта.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'predict') {
    getTransitions().then((t) => {
      const outgoing = t[msg.state] || {};
      const total = Object.values(outgoing).reduce((a, b) => a + b, 0);
      const candidates = total
        ? Object.entries(outgoing)
            .map(([url, c]) => ({ url, probability: c / total }))
            .filter((c) => c.probability >= (msg.threshold ?? 0.25))
            .sort((a, b) => b.probability - a.probability)
            .slice(0, msg.limit ?? 3)
        : [];
      sendResponse({ candidates });
    });
    return true; // асинхронный ответ
  }
});
