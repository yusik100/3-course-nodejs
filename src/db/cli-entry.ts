/**
 * Спільна перевірка «цей файл запущено як точку входу» для CLI-скриптів `src/db/*` (spec-04, §7).
 *
 * Потрібна, щоб `node dist/db/migrate.js …` і `tsx src/db/seed.ts` виконували команду, а імпорт того самого модуля
 * з тестів чи застосунку не мав побічних ефектів. `import.meta.url` модульний, тому URL виклику передається явно:
 * усередині цього файлу він указував би на `cli-entry.js`, а не на скрипт.
 */

import { pathToFileURL } from 'node:url';

export const isEntryPoint = (moduleUrl: string): boolean => {
  const entry = process.argv[1];
  return entry !== undefined && moduleUrl === pathToFileURL(entry).href;
};
