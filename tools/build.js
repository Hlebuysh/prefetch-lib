// Сборка расширения: ядро библиотеки копируется в extension/lib, чтобы
// фоновый сервис-воркер (ES-модуль) импортировал ровно тот же код, который
// покрыт тестами и прогоняется на офлайн-стенде. Дублирование логики в
// расширении лишило бы прототип доказательной силы.

import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, 'extension', 'lib');

// Копирование поштучно, а не cpSync: на Windows ARM64 рекурсивный cpSync
// по пути с кириллицей роняет процесс без сообщения.
function copyTree(from, to) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    if (entry.isDirectory()) copyTree(src, dst);
    else copyFileSync(src, dst);
  }
}

rmSync(target, { recursive: true, force: true });
copyTree(join(root, 'src'), target);

console.log(`Ядро библиотеки скопировано в ${target}`);
