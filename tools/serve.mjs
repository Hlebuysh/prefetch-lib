// Локальный сервер для демо-сайта: node tools/serve.mjs [порт] [задержка HTML, мс] [--plain]
//
// Раздаёт корень репозитория. HTML-документы отдаются с искусственной
// задержкой (по умолчанию 400 мс), имитирующей медленный сервер, — так
// эффект предзагрузки виден невооружённым глазом и в Navigation Timing.
//
// С флагом --plain страницы отдаются без подключения библиотеки — так удобно
// проверять расширение: предзагрузку на «чистом» сайте выполняет только оно.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.argv[2] ?? 8080);
const htmlDelayMs = Number(process.argv[3] ?? 400);
const plain = process.argv.includes('--plain');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = decodeURIComponent(url.pathname);
  if (path === '/') {
    // Перенаправление, а не подмена: относительные ссылки демо считаются от /demo/.
    res.writeHead(302, { location: '/demo/index.html' }).end();
    return;
  }
  const file = normalize(join(root, path));
  if (!file.startsWith(root + sep)) {
    res.writeHead(403).end();
    return;
  }
  try {
    let body = await readFile(file);
    const type = TYPES[extname(file)] ?? 'application/octet-stream';
    const isHtml = type.startsWith('text/html');
    if (isHtml && plain) body = body.toString('utf8').replace('<script type="module" src="demo.js"></script>', '');
    if (isHtml) await new Promise((resolve) => setTimeout(resolve, htmlDelayMs));
    const purpose = req.headers['sec-purpose'];
    console.log(`${req.method} ${path}${purpose ? `  [${purpose}]` : ''}`);
    // Ответ на <link rel="prefetch"> попадает в HTTP-кэш и пригодится при переходе,
    // только если он кэшируем, поэтому предзагрузке сервер разрешает жить 30 секунд.
    // Speculation Rules это не требуется: у них собственный буфер.
    const cache = isHtml && String(purpose ?? '').includes('prefetch') ? 'private, max-age=30' : 'no-cache';
    res.writeHead(200, { 'content-type': type, 'cache-control': cache }).end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Не найдено');
  }
}).listen(port, () => {
  console.log(`Демо: http://localhost:${port}/  (задержка HTML ${htmlDelayMs} мс${plain ? ', без библиотеки' : ''})`);
});
