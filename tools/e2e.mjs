// Сквозная проверка в настоящем Chrome: node tools/e2e.mjs [параметры]
//
//   --mode=auto|link   механизм загрузки в демо (по умолчанию auto — Speculation Rules)
//   --extension        проверять расширение из dist/extension на страницах без библиотеки
//   --thrift=N         бережливость политики (по умолчанию — как в библиотеке)
//   --headed           показать окно браузера
//   --chrome=путь      исполняемый файл Chrome (или переменная CHROME_PATH)
//
// Сценарий: открыть главную демо-сайта, провести курсор к ссылке «Каталог»,
// убедиться, что сервер получил запрос с заголовком Sec-Purpose: prefetch,
// кликнуть и проверить по Navigation Timing, что страница взята из предзагрузки.
//
// Зависимостей нет: браузером управляет протокол DevTools через WebSocket,
// встроенный в Node. Профиль браузера временный и удаляется после проверки.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Map(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]));
const mode = args.get('mode') ?? 'auto';
const withExtension = args.has('extension');
const port = Number(args.get('port') ?? 8137);
const htmlDelayMs = 400;
const origin = `http://localhost:${port}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(what, probe, timeoutMs = 8000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`не дождались: ${what}`);
    await sleep(stepMs);
  }
}

function findChrome() {
  const candidates = [
    args.get('chrome'),
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  const found = candidates.find((path) => typeof path === 'string' && existsSync(path));
  if (!found) throw new Error('Chrome не найден: укажите путь через --chrome=… или CHROME_PATH');
  return found;
}

/** Выполнить выражение в сервис-воркере расширения и вернуть результат. */
async function workerEval(cdp, extensionId, expression) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  const worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${extensionId}/`));
  if (!worker) return null;
  const attached = await cdp.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
  const { result } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, attached.sessionId);
  return result.value ?? null;
}

/** Минимальный клиент протокола DevTools. */
class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
      else waiter.resolve(message.result);
    });
  }

  ready() {
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('не удалось подключиться к DevTools')), { once: true });
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: нет ответа за 10 с`));
      }, 10_000);
      const settle = (fn) => (value) => {
        clearTimeout(timer);
        fn(value);
      };
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject), method });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  close() {
    this.ws.close();
  }
}

const serverLog = [];
const children = [];
let profileDir;

async function cleanup() {
  for (const child of children) child.kill();
  await sleep(300);
  if (profileDir) await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}

/** Обученное воркером состояние против полученного на стенде: веса и счётчики переходов. */
async function compareModels(replayed, { predictors, salt }) {
  const { anonymizeAddresses } = await import('../src/index.ts');
  const stored = await anonymizeAddresses(predictors, salt);
  const bare = (counts) => {
    const hash = (key) => key.split('\n').map((url) => url.slice(url.lastIndexOf('/') + 1)).join('+');
    return Object.entries(counts).flatMap(([from, row]) => Object.entries(row).map(([to, n]) => `${hash(from)}>${hash(to)}=${n}`)).sort();
  };
  const [a, b] = [bare(stored.markov.counts), bare(replayed.markov.counts)];
  // Координаты в записи округлены до пикселя, поэтому веса сравниваются с допуском, а число примеров — точно.
  const different = ['geometry', 'pointer'].flatMap((id) => {
    const [x, y] = [stored[id].model, replayed[id].model];
    const gap = Math.max(...[x.b, ...x.w].map((w, i) => Math.abs(w - [y.b, ...y.w][i]) / Math.max(1, Math.abs(w))));
    return x.n === y.n && gap <= 0.01 ? [] : [`${id}: примеров ${x.n} и ${y.n}, веса до ${(gap * 100).toFixed(2)} %`];
  });
  const transitions = a.filter((x) => !b.includes(x)).length + b.filter((x) => !a.includes(x)).length;
  if (transitions) different.push(`markov: ${transitions}`);
  return { same: !different.length, transitions: a.length, different };
}

/** Профиль чистый, а зерно случайности берётся из записи, поэтому повторяются решения всех вкладок и просмотров. */
async function replayRecorded(traces, settings, worker) {
  const { replayField } = await import('./field-replay.ts');
  const { agreement, recordedDecisions } = await import('./lead.ts');
  const { views, decisions, registry } = await replayField(traces, { settings });
  const recorded = recordedDecisions(views);
  const result = agreement(recorded, decisions);
  const same = result.recorded > 0 && result.sameMoment === result.recorded && result.repeated === result.recorded;
  if (!same) {
    const brief = (rows) => rows.map((d) => `${d.t} ${d.action} ${d.probability} …${d.url.slice(-6)}`).join('; ');
    views.forEach((v, i) => console.log(`  ${v.doc}#${v.seq} ${v.cause}: записано [${brief(recorded[i])}], повторено [${brief(decisions[i])}]`));
  }
  return { same, ...result, models: await compareModels(registry.exportState().predictors, worker) };
}

/**
 * Формат записей на живых событиях браузера: возврат, SPA-переход с отстающим DOM,
 * клик без перехода, открытие в новой вкладке, уход по адресу. Продолжает основной
 * сценарий: вкладка стоит на странице каталога, куда пришли кликом.
 */
async function traceScenario({ page, evaluate, cdp, extensionId, origin, targetId }) {
  const mouse = (type, x, y, extra = {}) => page('Input.dispatchMouseEvent', { type, x, y, pointerType: 'mouse', ...extra });
  const click = async (x, y, extra = {}) => {
    await mouse('mousePressed', x, y, { button: 'left', clickCount: 1, ...extra });
    await mouse('mouseReleased', x, y, { button: 'left', clickCount: 1, ...extra });
  };
  const glide = async (x, y) => {
    for (let i = 5; i >= 0; i--) {
      await mouse('mouseMoved', x + i * 30, y + i * 20);
      await sleep(45);
    }
  };
  // Всплывающее окно открывалось вкладкой: фоновая вкладка не обрабатывает события мыши.
  await page('Page.bringToFront');
  // На медленном канале политика отвергла бы любую ссылку, и проверка решений прошла бы вхолостую.
  await page('Network.enable');
  await page('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: 1_250_000, uploadThroughput: 1_250_000, connectionType: 'wifi' });
  await sleep(300);
  const started = Date.now();

  await evaluate(`addEventListener('pagehide', (e) => { sessionStorage.setItem('e2e-persisted', e.persisted); })`);
  const { entries, currentIndex } = await page('Page.getNavigationHistory');
  await page('Page.navigateToHistoryEntry', { entryId: entries[currentIndex - 1].id });
  await waitFor('возврат на главную', () => evaluate(`location.pathname.endsWith('/index.html') && document.readyState === 'complete'`).catch(() => false));
  await sleep(600);

  await evaluate(`(() => {
    const box = document.createElement('div');
    box.id = 'e2e';
    box.style.cssText = 'position:fixed;left:0;top:0;width:600px;height:300px;background:#fff;z-index:99999';
    const add = (id, href, top, onclick) => {
      const a = Object.assign(document.createElement('a'), { id, href, textContent: id, onclick });
      a.style.cssText = 'position:absolute;left:40px;width:200px;height:40px;top:' + top + 'px';
      box.append(a);
    };
    add('stay', '/demo/e2e-stay', 20, (e) => e.preventDefault());
    add('spa', '/demo/e2e-spa', 90, (e) => {
      e.preventDefault();
      history.pushState(null, '', '/demo/e2e-spa');
      setTimeout(() => history.replaceState(null, '', '/demo/e2e-spa/overview'), 30);
      setTimeout(() => document.getElementById('spa').remove(), 300);
    });
    add('tab', '/demo/catalog.html?tab', 160, null);
    document.body.append(box);
  })()`);
  await sleep(700);
  await glide(140, 40);
  await sleep(300);
  await click(140, 40);
  await sleep(1500);
  await glide(140, 180);
  await click(140, 180, { modifiers: 2 });
  await sleep(500);
  await glide(140, 110);
  await sleep(300);
  await click(140, 110);
  await sleep(1500);
  // SPA-возврат и перезагрузка: воркер учитывает их иначе, чем страница.
  await evaluate('history.back()');
  await sleep(700);
  await page('Page.reload');
  await sleep(1500);
  await page('Page.navigate', { url: `${origin}/demo/catalog.html?left` });
  await sleep(1500);
  await cdp.send('Target.closeTarget', { targetId });
  await sleep(2600);

  const stored = await workerEval(cdp, extensionId, 'chrome.storage.local.get(null)');
  const all = Object.entries(stored).filter(([key]) => /^webprefetch\.traces\.\d+$/.test(key)).flatMap(([, items]) => items);
  all.sort((a, b) => a.start - b.start);
  const views = all.filter((v) => v.start > started - 60_000);
  const spa = views.find((v) => v.result === 'spa');
  const following = (n) => spa && views.find((v) => v.doc === spa.doc && v.seq === spa.seq + n);
  const after = following(2);
  const clicked = views.find((v) => v.outcome.kind === 'click' && v.exit);
  const back = views.find((v) => v.exit?.qualifiers.includes('forward_back'));
  const returned = views.filter((v) => v.start > started);
  const raw = JSON.stringify(all);
  const replayed = await replayRecorded(all, stored['webprefetch.settings'], { predictors: stored['webprefetch.models'].predictors, salt: stored['webprefetch.salt'] });
  return [
    ['версия 2 и сборка в каждой записи', all.length > 0 && all.every((v) => v.v === 2 && v.config.version), `записей ${all.length}`],
    ['клик подтверждён загрузкой той же страницы', !!clicked && clicked.exit.url === clicked.outcome.url, clicked && `${clicked.exit.transition}, +${Math.round(clicked.exit.t)} мс`],
    ['уход кнопкой «назад»', back?.outcome.kind === 'unknown', back && back.exit.transition],
    ['просмотр после возврата', returned[0]?.cause === 'traverse' || returned[0]?.cause === 'load', returned[0]?.cause === 'traverse' ? 'из bfcache' : `новая загрузка: ${returned[0]?.cause}`],
    ['клик без перехода', views.some((v) => v.result === 'stayed')],
    ['ссылка открыта в другой вкладке', views.some((v) => v.steps.some((s) => s[0] === 'o') && v.opened?.length === 1)],
    ['SPA-переход подтверждён', following(1)?.cause === 'push' && after?.cause === 'replace'],
    ['нажатая ссылка не выбрана на новом экране', !!after && !after.decisions.some(([, link]) => after.links[link].url === spa.outcome.url || after.links[link].url === spa.links[spa.outcome.link]?.url), after && `решений ${after.decisions.length}, тактов ${after.rounds.length}, канал ${(after.conditions.at(-1) ?? after).env?.downlinkMbps} Мбит/с`],
    ['место ссылок в разметке записано', all.every((v) => v.layout.every((e) => v.traits.some((x) => x[1] === e[1]))) && all.some((v) => v.traits.some((x) => x[4] > 1)), `областей: ${[...new Set(all.flatMap((v) => v.traits.map((x) => x[2])))].join(', ')}`],
    ['исчезнувшая ссылка отмечена', !!after?.layout.some((e) => e[2] === 'removed')],
    ['перезагрузка', views.some((v) => v.exit?.transition === 'reload')],
    ['уход по адресу', views.some((v) => v.start > after?.start && v.outcome.kind === 'unknown' && v.exit?.transition === 'typed')],
    ['закрытие вкладки', all.at(-1).exit?.transition === 'closed' && all.at(-1).outcome.kind === 'unknown'],
    ['решения всех просмотров повторены по записи', replayed.same, `${replayed.sameMoment} из ${replayed.recorded}`],
    ['обученные модели совпали со стендом', replayed.models.same, replayed.models.same ? `переходов ${replayed.models.transitions}` : `разошлись ${replayed.models.different.join(', ')}`],
    ['адреса обезличены', !raw.includes('localhost') && !raw.includes('e2e-') && !raw.includes('://')],
  ];
}

async function main() {
  if (!existsSync(join(root, 'dist', 'webprefetch.js'))) throw new Error('нет сборки: сначала выполните npm run build');

  // 1. Демо-сервер. В режиме расширения страницы отдаются без библиотеки.
  const serverArgs = [join(root, 'tools', 'serve.mjs'), String(port), String(htmlDelayMs)];
  if (withExtension) serverArgs.push('--plain');
  const server = spawn(process.execPath, serverArgs, { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(server);
  server.stdout.setEncoding('utf8');
  server.stdout.on('data', (chunk) => serverLog.push(...chunk.split('\n').filter(Boolean)));
  await waitFor('запуск демо-сервера', () => serverLog.length > 0);

  // 2. Браузер с временным профилем.
  profileDir = await mkdtemp(join(tmpdir(), 'webprefetch-e2e-'));
  const chromeArgs = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1280,900',
  ];
  if (!args.has('headed')) chromeArgs.push('--headless=new');
  if (withExtension) {
    // Загрузка распакованного расширения через DevTools (Extensions.loadUnpacked).
    chromeArgs.push('--enable-unsafe-extension-debugging');
  }
  chromeArgs.push('about:blank');
  const chrome = spawn(findChrome(), chromeArgs, { stdio: 'ignore' });
  children.push(chrome);

  const portFile = join(profileDir, 'DevToolsActivePort');
  const [debugPort, browserPath] = await waitFor('порт DevTools', async () => {
    const text = await readFile(portFile, 'utf8').catch(() => '');
    const lines = text.trim().split('\n');
    return lines.length >= 2 ? lines : null;
  });

  const cdp = new Cdp(`ws://127.0.0.1:${debugPort}${browserPath}`);
  await cdp.ready();
  const version = await cdp.send('Browser.getVersion');
  console.log(`Браузер: ${version.product}${args.has('headed') ? '' : ' (headless)'}`);

  let extensionId = null;
  if (withExtension) {
    const extensionDir = join(root, 'dist', 'extension');
    try {
      const { id } = await cdp.send('Extensions.loadUnpacked', { path: extensionDir });
      extensionId = id;
      console.log(`Расширение загружено: ${id}`);
      await sleep(1000); // сервис-воркеру нужно время на запуск
      // Запись траекторий включается так же, как флажком во всплывающем окне.
      await workerEval(
        cdp,
        id,
        "chrome.storage.local.get('webprefetch.settings').then((s) => chrome.storage.local.set({ 'webprefetch.settings': { ...(s['webprefetch.settings'] ?? {}), collectTraces: true } }))",
      );
    } catch (error) {
      throw new Error(`не удалось загрузить расширение (${error.message}); проверьте его вручную через chrome://extensions`);
    }
  }

  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => cdp.send(method, params, sessionId);
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(`ошибка на странице: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value;
  };
  await page('Page.enable');
  await page('Runtime.enable');

  // 3. Настройки демо и главная страница.
  if (!withExtension) {
    const settings = { mode };
    if (args.has('thrift')) settings.thrift = Number(args.get('thrift'));
    await page('Page.addScriptToEvaluateOnNewDocument', {
      source: `if (location.origin === ${JSON.stringify(origin)} && !localStorage.getItem('webprefetch.demo.settings'))
        localStorage.setItem('webprefetch.demo.settings', ${JSON.stringify(JSON.stringify(settings))});`,
    });
  }
  await page('Page.navigate', { url: `${origin}/demo/index.html` });
  await waitFor('загрузка главной', () => evaluate(`document.readyState === 'complete' && !!document.querySelector('a.hero')`));
  if (!withExtension) await waitFor('запуск движка', () => evaluate('!!window.webprefetch'));
  await sleep(500);

  const info = await evaluate(`(() => {
    const r = document.querySelector('a.hero').getBoundingClientRect();
    return {
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      downlink: navigator.connection?.downlink,
      visible: document.visibilityState,
      policy: document.getElementById('wp-policy')?.textContent ?? null,
    };
  })()`);
  console.log(`Оценка канала: ${info.downlink} Мбит/с; вкладка: ${info.visible}`);
  if (info.policy) console.log(info.policy);

  // 4. Курсор движется к ссылке по прямой и останавливается на ней.
  const target = { x: info.rect.x + info.rect.width / 2, y: info.rect.y + info.rect.height / 2 };
  const start = { x: target.x + 420, y: target.y - 230 };
  const steps = 12;
  const logMark = serverLog.length;
  const moveStarted = Date.now();
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    await page('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: start.x + (target.x - start.x) * t,
      y: start.y + (target.y - start.y) * t,
      pointerType: 'mouse',
    });
    await sleep(45);
  }

  const isPrefetch = (line) => line.includes('/demo/catalog.html') && line.includes('[prefetch');
  let prefetchSeenMs = null;
  try {
    await waitFor('запрос предзагрузки на сервере', () => serverLog.slice(logMark).some(isPrefetch), 4000, 25);
    prefetchSeenMs = Date.now() - moveStarted;
  } catch {
    // Отсутствие запроса — результат проверки, а не сбой сценария.
  }
  const decisions = withExtension ? null : await evaluate(`document.getElementById('wp-decisions').innerText`);
  const scored = withExtension ? null : await evaluate(`document.getElementById('wp-scored').innerText`);
  const rules = await evaluate(`[...document.querySelectorAll('script[type=speculationrules]')].map((s) => s.textContent)`);
  const links = await evaluate(`[...document.querySelectorAll('link[rel=prefetch]')].map((l) => l.href)`);

  // Дать предзагрузке завершиться (сервер отвечает с задержкой), затем клик.
  await sleep(htmlDelayMs + 300);
  await page('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 });
  await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1 });
  await waitFor('переход в каталог', () =>
    evaluate(`location.pathname.endsWith('/catalog.html') && document.readyState === 'complete'`).catch(() => false),
  );
  const nav = await evaluate(`(() => {
    const n = performance.getEntriesByType('navigation')[0];
    return { deliveryType: n.deliveryType, ttfbMs: Math.round(Math.max(0, n.responseStart - (n.activationStart ?? 0))), prerendered: (n.activationStart ?? 0) > 0 };
  })()`);

  // В режиме расширения — что дошло до сервис-воркера (он единственный пишет в хранилище).
  let stored = null;
  let popup = null;
  if (extensionId) {
    await sleep(2500); // обратная связь уходит при выгрузке страницы, запись в хранилище отложенная
    stored = await workerEval(cdp, extensionId, 'chrome.storage.local.get(null)');
    // Всплывающее окно открывается как обычная вкладка: проверяем, что оно показывает те же данные.
    const popupTarget = await cdp.send('Target.createTarget', { url: `chrome-extension://${extensionId}/popup.html` });
    const popupSession = await cdp.send('Target.attachToTarget', { targetId: popupTarget.targetId, flatten: true });
    await sleep(1000);
    const { result: popupResult } = await cdp.send(
      'Runtime.evaluate',
      {
        expression: `JSON.stringify({
          counts: document.getElementById('counts')?.textContent,
          precision: document.getElementById('precision')?.textContent,
          ttfb: document.getElementById('ttfb')?.textContent,
          models: document.getElementById('models')?.children.length,
          mechanism: document.getElementById('mechanism')?.value,
        })`,
        returnByValue: true,
      },
      popupSession.sessionId,
    );
    popup = JSON.parse(popupResult.value ?? 'null');
  }

  const scenario = extensionId ? await traceScenario({ page, evaluate, cdp, extensionId, origin, targetId }) : null;

  cdp.close();

  // 5. Отчёт.
  const servedFromPrefetch = nav.prerendered || nav.deliveryType === 'navigational-prefetch' || nav.deliveryType === 'cache';
  console.log('');
  console.log(`Режим: ${withExtension ? 'расширение' : `библиотека на странице, механизм ${mode}`}`);
  if (scored) console.log(`Оценки моделей перед кликом:\n  ${scored.replaceAll('\n', '\n  ')}`);
  if (decisions) console.log(`Решения политики: ${decisions.replaceAll('\n', '; ')}`);
  console.log(`Правила Speculation Rules в документе: ${rules.length ? rules.join(' ') : 'нет'}`);
  console.log(`Элементы <link rel=prefetch>: ${links.length ? links.join(', ') : 'нет'}`);
  console.log(`Запрос предзагрузки на сервере: ${prefetchSeenMs === null ? 'НЕТ' : `да, ответ отдан через ${prefetchSeenMs} мс после начала движения (включая задержку сервера)`}`);
  console.log(`Страница каталога получена: deliveryType = "${nav.deliveryType}", TTFB = ${nav.ttfbMs} мс (задержка сервера ${htmlDelayMs} мс)`);
  let feedbackOk = true;
  if (extensionId) {
    const metrics = stored?.['webprefetch.stats']?.metrics;
    const loads = stored?.['webprefetch.stats']?.loads;
    const models = Object.keys(stored?.['webprefetch.models']?.predictors ?? {});
    feedbackOk = !!metrics && metrics.hits.prefetch >= 1 && loads?.prefetched >= 1 && models.length > 0;
    console.log(
      metrics
        ? `Сервис-воркер: просмотров ${metrics.views}, переходов ${metrics.navigations}, prefetch ${metrics.speculations.prefetch}, ` +
            `попаданий ${metrics.hits.prefetch}; загрузок страниц ${loads.total}, из предзагрузки ${loads.prefetched}; ` +
            `сохранены модели: ${models.join(', ') || 'нет'}`
        : `Сервис-воркер: статистика НЕ найдена (ключи хранилища: ${Object.keys(stored ?? {}).join(', ') || 'нет'})`,
    );
    console.log(
      popup
        ? `Всплывающее окно: загрузок / попаданий ${popup.counts}, точность ${popup.precision}, TTFB с предзагрузкой / без ${popup.ttfb}, ` +
            `моделей в списке ${popup.models}, механизм ${popup.mechanism}`
        : 'Всплывающее окно: НЕ открылось',
    );
    feedbackOk &&= !!popup && popup.models > 0 && popup.counts?.trim() === '1 / 1';

    // Запись просмотра: курсор, ссылки, исход, загрузка следующей страницы, адреса — хешами.
    const chunks = Object.entries(stored ?? {}).filter(([key]) => /^webprefetch\.traces\.\d+$/.test(key)).flatMap(([, items]) => items);
    const trace = chunks.find((t) => t.outcome?.link >= 0);
    const raw = JSON.stringify(chunks);
    const anonymous = chunks.length > 0 && !raw.includes('localhost') && !raw.includes('catalog');
    console.log(
      trace
        ? `Запись просмотра: записей ${chunks.length}, шагов ${trace.steps.length}, ссылок ${trace.links.length} (с геометрией ${trace.links.filter((l) => l.rect).length}), ` +
            `решений ${trace.decisions.length}, исход — ссылка №${trace.outcome.link} через ${trace.outcome.t} мс, ` +
            `загрузка перехода: ${trace.load ? `из предзагрузки — ${trace.load.prefetched ? 'да' : 'нет'}, TTFB ${Math.round(trace.load.ttfbMs)} мс` : 'нет данных'}; ` +
            `адреса обезличены — ${anonymous ? 'да' : 'НЕТ'}`
        : `Запись просмотра: НЕ найдена (записей ${chunks.length}; collectTraces = ${stored?.['webprefetch.settings']?.collectTraces}; ключи: ${Object.keys(stored ?? {}).join(', ')})`,
    );
    feedbackOk &&= !!trace && trace.steps.length > 0 && trace.load?.prefetched === true && anonymous;
    for (const [name, passed, detail] of scenario) {
      console.log(`Сценарий записи — ${name}: ${passed ? 'да' : 'НЕТ'}${detail ? ` (${detail})` : ''}`);
      feedbackOk &&= passed;
    }
  }
  console.log('');
  const ok = prefetchSeenMs !== null && servedFromPrefetch && nav.ttfbMs < htmlDelayMs / 2 && feedbackOk;
  console.log(ok ? 'ИТОГ: предзагрузка сработала и была использована при переходе.' : 'ИТОГ: предзагрузка НЕ подтверждена.');
  return ok;
}

let ok = false;
try {
  ok = await main();
} catch (error) {
  console.error(`Ошибка: ${error.message}`);
  if (serverLog.length) console.error(`Журнал сервера (хвост):\n  ${serverLog.slice(-8).join('\n  ')}`);
} finally {
  await cleanup();
}
process.exit(ok ? 0 : 1);
