// Управление настоящим Chrome по протоколу DevTools без зависимостей:
// WebSocket встроен в Node, профиль браузера временный и удаляется при закрытии.
// Используется восстановлением геометрии страниц (serp-geometry.ts); e2e.mjs пока
// содержит собственную копию тех же функций.

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Опрашивает `probe`, пока тот не вернёт истинное значение; по истечении времени — ошибка. */
export async function waitFor<T>(what: string, probe: () => T | Promise<T>, timeoutMs = 8000, stepMs = 100): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`не дождались: ${what}`);
    await sleep(stepMs);
  }
}

export function findChrome(explicit?: string): string {
  const candidates = [
    explicit,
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

interface Waiter {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  method: string;
}

/** Минимальный клиент протокола DevTools. */
export class Cdp {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, Waiter>();

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
      else waiter.resolve(message.result);
    });
  }

  ready(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', () => reject(new Error('не удалось подключиться к DevTools')), { once: true });
    });
  }

  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  close(): void {
    this.ws.close();
  }
}

export interface ChromeOptions {
  chromePath?: string;
  headed?: boolean;
  /** Дополнительные флаги командной строки. */
  args?: string[];
}

export interface Chrome {
  cdp: Cdp;
  /** Строка версии, например «Chrome/142.0.0.0». */
  product: string;
  process: ChildProcess;
  close(): Promise<void>;
}

/** Запускает Chrome с временным профилем и подключается к его DevTools. */
export async function launchChrome(options: ChromeOptions = {}): Promise<Chrome> {
  const profileDir = await mkdtemp(join(tmpdir(), 'webprefetch-chrome-'));
  const chromeArgs = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    ...(options.args ?? []),
  ];
  if (!options.headed) chromeArgs.push('--headless=new');
  chromeArgs.push('about:blank');
  const child = spawn(findChrome(options.chromePath), chromeArgs, { stdio: 'ignore' });
  const close = async (): Promise<void> => {
    child.kill();
    await sleep(300);
    await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  };
  try {
    const portFile = join(profileDir, 'DevToolsActivePort');
    const [debugPort, browserPath] = await waitFor('порт DevTools', async () => {
      const lines = (await readFile(portFile, 'utf8').catch(() => '')).trim().split('\n');
      return lines.length >= 2 ? lines : null;
    });
    const cdp = new Cdp(`ws://127.0.0.1:${debugPort}${browserPath}`);
    await cdp.ready();
    const version = await cdp.send('Browser.getVersion');
    return {
      cdp,
      product: version.product,
      process: child,
      close: async () => {
        cdp.close();
        await close();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export interface PageSession {
  targetId: string;
  sessionId: string;
  send(method: string, params?: object): Promise<any>;
  /** Вычисляет выражение на странице и возвращает значение (сериализуемое в JSON). */
  evaluate(expression: string): Promise<any>;
}

/** Открывает вкладку и возвращает сеанс DevTools для неё. */
export async function openPage(cdp: Cdp, url = 'about:blank'): Promise<PageSession> {
  const { targetId } = await cdp.send('Target.createTarget', { url });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method: string, params: object = {}): Promise<any> => cdp.send(method, params, sessionId);
  const evaluate = async (expression: string): Promise<any> => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(`ошибка на странице: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value;
  };
  await send('Page.enable');
  await send('Runtime.enable');
  return { targetId, sessionId, send, evaluate };
}
