// Демо-страница: подключает библиотеку и показывает, что происходит внутри конвейера.
// Запуск: npm run build && npm run demo → http://localhost:8080/

import { browserEnvironment, createWebPrefetch, DomExecutor, emptyMetrics, mergeMetrics, summarize, UtilityPolicy } from '/dist/webprefetch.js';

const NAV = [
  ['index.html', 'Главная'],
  ['catalog.html', 'Каталог'],
  ['about.html', 'О проекте'],
];

const here = location.pathname.split('/').pop() || 'index.html';
document.body.insertAdjacentHTML(
  'afterbegin',
  `<nav class="top">${NAV.map(([href, title]) => `<a href="${href}"${href === here ? ' aria-current="page"' : ''}>${title}</a>`).join('')}</nav>`,
);
document.body.insertAdjacentHTML(
  'beforeend',
  `<aside class="panel">
     <h2>WebPrefetch</h2>
     <dl id="wp-load"></dl>
     <h3>Кандидаты</h3>
     <table id="wp-scored"><tbody><tr><td class="muted">подвигайте курсором</td></tr></tbody></table>
     <h3>Действия на этой странице</h3>
     <ul id="wp-decisions"><li class="muted">пока нет</li></ul>
     <h3>За сессию</h3>
     <dl id="wp-metrics"></dl>
     <h3>Настройки</h3>
     <dl>
       <dt>Механизм</dt>
       <dd><select id="wp-mode"><option value="auto">Speculation Rules</option><option value="link">&lt;link rel=prefetch&gt;</option></select></dd>
       <dt>Бережливость <span id="wp-thrift-value"></span></dt>
       <dd><input id="wp-thrift" type="range" min="0.5" max="16" step="0.5" /></dd>
     </dl>
     <p class="muted" id="wp-policy"></p>
   </aside>`,
);

const $ = (id) => document.getElementById(id);
const short = (url) => new URL(url).pathname.split('/').pop() + new URL(url).search;
const row = (dl, pairs) => (dl.innerHTML = pairs.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join(''));

// Как браузер получил эту страницу — проверка, что предзагрузка действительно использована.
const nav = performance.getEntriesByType('navigation')[0];
// «кэш» — признак того, что сработал <link rel="prefetch">: сервер демо запрещает обычное кэширование.
const delivery =
  nav?.activationStart > 0 ? 'prerender' : nav?.deliveryType === 'navigational-prefetch' ? 'prefetch' : nav?.deliveryType === 'cache' ? 'кэш' : 'сеть';
row($('wp-load'), [
  ['Страница получена', `<b class="${delivery === 'сеть' ? '' : 'ok'}">${delivery}</b>`],
  ['TTFB', `${Math.round(Math.max(0, (nav?.responseStart ?? 0) - (nav?.activationStart ?? 0)))} мс`],
]);

// Метрики живут в пределах документа; для демо суммируем их по сессии вкладки.
const METRICS_KEY = 'webprefetch.demo.metrics';
const stored = () => JSON.parse(sessionStorage.getItem(METRICS_KEY) ?? 'null') ?? emptyMetrics();
function renderMetrics() {
  const s = summarize(stored());
  row($('wp-metrics'), [
    ['Загрузок / попаданий', `${s.speculations} / ${s.hits}`],
    ['Точность', s.speculations ? `${Math.round(s.precision * 100)} %` : '—'],
    ['Полнота', s.navigations ? `${Math.round(s.recall * 100)} %` : '—'],
    ['Опережение', s.hits ? `${Math.round(s.meanLeadMs)} мс` : '—'],
  ]);
}
renderMetrics();

// Настройки демо живут в localStorage и применяются при загрузке страницы.
const SETTINGS_KEY = 'webprefetch.demo.settings';
const settings = { mode: 'auto', thrift: 2, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') };
const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

const executor = new DomExecutor({ mode: settings.mode });
const policy = new UtilityPolicy({ thrift: settings.thrift });
const engine = createWebPrefetch({ executor, policy });

$('wp-mode').value = settings.mode;
$('wp-mode').onchange = (event) => {
  settings.mode = event.target.value;
  saveSettings();
  location.reload();
};
$('wp-thrift').value = settings.thrift;
$('wp-thrift-value').textContent = settings.thrift;
$('wp-thrift').oninput = (event) => ($('wp-thrift-value').textContent = event.target.value);
$('wp-thrift').onchange = (event) => {
  settings.thrift = Number(event.target.value);
  saveSettings();
  location.reload();
};
const downlink = navigator.connection?.downlink;
$('wp-policy').textContent =
  `Порог prefetch: p ≥ ${policy.threshold('prefetch', browserEnvironment()).toFixed(2)}` +
  (downlink ? ` при оценке канала ${downlink} Мбит/с` : '') +
  `; механизм: ${executor.mechanism}.`;

engine.on('round', ({ scored, decisions }) => {
  const top = scored.slice(0, 5);
  if (top.length) {
    $('wp-scored').innerHTML = top
      .map(
        (s) =>
          `<tr><td>${short(s.url)}</td><td class="num">${s.probability.toFixed(2)}</td><td class="muted">${Object.entries(s.contributions)
            .map(([id, p]) => `${id} ${p.toFixed(2)}`)
            .join(' · ')}</td></tr>`,
      )
      .join('');
  }
  for (const d of decisions) {
    const list = $('wp-decisions');
    if (list.querySelector('.muted')) list.innerHTML = '';
    list.insertAdjacentHTML('beforeend', `<li><b>${d.action}</b> ${short(d.url)} <span class="muted">p = ${d.probability.toFixed(2)}</span></li>`);
  }
});

engine.on('feedback', () => {
  sessionStorage.setItem(METRICS_KEY, JSON.stringify(mergeMetrics(stored(), engine.metrics.drain())));
  renderMetrics();
});

await engine.start();
window.webprefetch = engine; // для экспериментов из консоли
