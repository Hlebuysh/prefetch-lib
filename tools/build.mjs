// Сборка: библиотека (ESM + типы), браузерный бандл и распакованное расширение.
//
//   dist/lib/            — npm-пакет: модули ESM и объявления типов (tsc)
//   dist/webprefetch.js  — один файл для <script type="module"> и демо
//   dist/extension/      — каталог для «Загрузить распакованное расширение»

import { execFileSync } from 'node:child_process';
import { cp, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

await rm(dist, { recursive: true, force: true });
await mkdir(join(dist, 'extension'), { recursive: true });

execFileSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.json')], { stdio: 'inherit' });

const common = { bundle: true, target: 'es2022', legalComments: 'none', logLevel: 'info' };

await build({
  ...common,
  entryPoints: [join(root, 'src/index.ts')],
  outfile: join(dist, 'webprefetch.js'),
  format: 'esm',
});

// Контент-скрипты не поддерживают ES-модули, поэтому content.js собирается как IIFE.
await build({
  ...common,
  entryPoints: [join(root, 'extension/src/content.ts')],
  outfile: join(dist, 'extension/content.js'),
  format: 'iife',
});
await build({
  ...common,
  entryPoints: [join(root, 'extension/src/background.ts'), join(root, 'extension/src/popup.ts')],
  outdir: join(dist, 'extension'),
  format: 'esm',
});

await cp(join(root, 'extension/static'), join(dist, 'extension'), { recursive: true });
console.log('Готово: dist/lib, dist/webprefetch.js, dist/extension');
