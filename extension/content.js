// Content-скрипт расширения.
//
// Сообщает фоновому воркеру сетевой контекст страницы, получает готовый
// список кандидатов с уровнями eagerness и применяет его через Speculation
// Rules API (с fallback на <link rel="prefetch">). Также возвращает воркеру
// фактический объём документа — им уточняется оценка стоимости предзагрузки.

const applied = new Set();

function networkContext() {
  const c = navigator.connection;
  return {
    effectiveType: c?.effectiveType || '4g',
    saveData: Boolean(c?.saveData),
    rttMs: c?.rtt ?? 100,
    downlinkMbps: c?.downlink ?? 10,
  };
}

function supportsSpeculationRules() {
  return 'supports' in HTMLScriptElement && HTMLScriptElement.supports('speculationrules');
}

/** Кандидаты с разной нетерпеливостью не могут лежать в одном правиле. */
function buildRules(candidates) {
  const rules = {};
  for (const c of candidates) {
    const strategy = c.strategy || 'prefetch';
    const eagerness = c.eagerness || 'moderate';
    const list = (rules[strategy] ||= []);
    const group = list.find((g) => g.eagerness === eagerness);
    if (group) group.urls.push(c.url);
    else list.push({ source: 'list', urls: [c.url], eagerness });
  }
  return rules;
}

function apply(candidates) {
  const fresh = candidates.filter((c) => !applied.has(c.url));
  if (!fresh.length) return;

  if (supportsSpeculationRules()) {
    const script = document.createElement('script');
    script.type = 'speculationrules';
    script.textContent = JSON.stringify(buildRules(fresh));
    document.head.appendChild(script);
  } else {
    for (const c of fresh) {
      const link = document.createElement('link');
      link.rel = 'prefetch';
      link.href = c.url;
      document.head.appendChild(link);
    }
  }
  fresh.forEach((c) => applied.add(c.url));
}

function reportSize() {
  const [nav] = performance.getEntriesByType('navigation');
  if (nav?.transferSize) {
    chrome.runtime.sendMessage({ type: 'observeSize', url: location.href, bytes: nav.transferSize });
  }
}

function requestPrediction() {
  reportSize();
  chrome.runtime.sendMessage(
    { type: 'predict', url: location.href, net: networkContext() },
    (resp) => {
      if (resp?.candidates?.length) apply(resp.candidates);
    }
  );
}

// Запуск после простоя основного потока, чтобы не мешать отрисовке.
if (document.readyState === 'complete') {
  requestPrediction();
} else {
  window.addEventListener('load', () => setTimeout(requestPrediction, 200));
}
