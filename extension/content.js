// Content-скрипт расширения.
// Выполняется на странице, отслеживает текущий URL, запрашивает у фонового
// воркера предсказания и применяет их через Speculation Rules API
// (с fallback на <link rel="prefetch">). Это клиентский слой исполнения.

const THRESHOLD = 0.25;
const LIMIT = 3;
const applied = new Set();

function normalize(url) {
  try {
    const u = new URL(url, location.href);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}

function supportsSpeculationRules() {
  return (
    'supports' in HTMLScriptElement &&
    HTMLScriptElement.supports('speculationrules')
  );
}

function applyPrefetch(candidates) {
  const fresh = candidates
    .map((c) => c.url)
    .filter((u) => !applied.has(u));
  if (!fresh.length) return;

  if (supportsSpeculationRules()) {
    const script = document.createElement('script');
    script.type = 'speculationrules';
    script.textContent = JSON.stringify({
      prefetch: [{ source: 'list', urls: fresh }],
    });
    document.head.appendChild(script);
  } else {
    fresh.forEach((url) => {
      const link = document.createElement('link');
      link.rel = 'prefetch';
      link.href = url;
      document.head.appendChild(link);
    });
  }
  fresh.forEach((u) => applied.add(u));
}

function requestPrediction() {
  const state = normalize(location.href);
  chrome.runtime.sendMessage(
    { type: 'predict', state, threshold: THRESHOLD, limit: LIMIT },
    (resp) => {
      if (resp && resp.candidates) applyPrefetch(resp.candidates);
    }
  );
}

// Запуск после простоя основного потока, чтобы не мешать отрисовке.
if (document.readyState === 'complete') {
  requestPrediction();
} else {
  window.addEventListener('load', () => setTimeout(requestPrediction, 200));
}
