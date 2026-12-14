---
status: 'accepted'
date: 2026-12-14
decision-makers: автор
---

# Винесення Tickets у внутрішню бібліотеку `@task-tracker/tickets` з чистим DI

## Context and Problem Statement

Baseline на реальному `node dist/index.js` (bench-БД: 20 000 tickets, 60 000 comments, 8 users, 1 000 idempotency
keys; 3 повтори, артефакти — `reports/perf/baseline/`) показав, що найвразливіший модуль — `tickets`:

- **S1 (читання):** RPS median 3.02, p95 2986.68 ms, CPU 109.62 %, ELU 99.87 %, event-loop delay p99
  2497.71 ms, RSS peak 375.32 MB; профіль: `all` у `db/client.js` — 32.4 %, GC — 13.5 %, `mapTicketRow` — 7.8 %,
  `mapTicketWithAuthors` — 2.9 %.
- **S2 (запис):** RPS median 38.45, p95 289.99 ms, CPU 12.37 %, ELU 99.93 %, event-loop delay p99 309.59 ms;
  профіль: `withTransaction` у `db/transaction.js` — 64.8 % (синхронний fsync на `COMMIT` за дефолтного
  `synchronous=FULL` і відкриття write-транзакції навіть на replay).
- **S3 (змішаний трафік + `/health`):** RPS median 9.95, p95 1428.91 ms, `/health` p99 1736.26 ms, CPU 102.69 %;
  профіль той самий, що в S1. Різниця `LOG_LEVEL=info` проти `silent` — у межах шуму (S3: 9.95 vs 9.88 RPS),
  тож логи не головний боттлнек.
- **EXPLAIN QUERY PLAN:** `index/0001-core-indexes` уже переводить фільтри й `countComments` у
  `SEARCH … USING INDEX` / `COVERING INDEX` без `USE TEMP B-TREE`, тому нові індекси в `index/0002-*.sql`
  не додаємо — вони лише сповільнили б витратний S2.

Архітектурна проблема окрема: бізнес-правила Tickets зараз живуть у `src/modules/tickets/tickets.service.ts`
і залежать від `getLogger()` (`AsyncLocalStorage`), `AppError` зі `statusCode` та `src/core/domain.ts`. Сер­віс
неможливо перевикористати поза застосунком, а змішування межі модуля й оптимізацій в одному кроці зробило б
диф важкочитним і зламало б порівняння з baseline. Тому спочатку фіксуємо межу й DI, а оптимізації робимо
наступним кроком за тими самими вимірами.

## Decision Drivers

- Дані baseline: оптимізувати треба саме `tickets`, але окремо від архітектурної межі, щоб до/після були
  порівнюваними.
- Фізична межа модуля з публічним контрактом: заборона глибоких імпортів, самодостатні типи/порти/помилки.
- Чистий DI: репозиторії, `UsersDirectory` і логер передаються явно через фабрику; усередині бібліотеки немає
  Service Locator, `getLogger()` та `AsyncLocalStorage`.
- Мінімум залежностей (ADR-0001): нуль нових runtime-залежностей; `node:crypto` — вбудований модуль Node.
- Збереження API-контракту, наявних unit/integration/e2e-тестів, Stryker і coverage як доказових перевірок.
- Адаптери (`memory`/`sqlite`), HTTP-роути, схеми й мапер помилок лишаються в застосунку, щоб бібліотека не
  знала про `fastify`, `node:sqlite` та ALS.
- Відтворювана збірка й деплой: workspace-пакет збирається першим, CI/pre-push/Docker враховують порядок.

## Considered Options

- npm workspace `packages/tickets` (`@task-tracker/tickets`) зі власним `tsconfig` → `dist` і строгим `exports` — обрано
- Залишити модуль у `src/modules/tickets` і зробити лише внутрішній рефакторинг/DI
- Локальна тека `packages/tickets` без workspace-пакета (відносні імпорти джерела)
- Винести в пакет разом із сервісом ще адаптери й HTTP-шар (або спільний `core`-пакет)
- Опублікувати пакет у npm-реєстр як зовнішню залежність

## Decision Outcome

Обрано "npm workspace `packages/tickets` (`@task-tracker/tickets`) зі власним `tsconfig` → `dist` і строгим
`exports`", бо це дає справжню межу з типізованим публічним контрактом без нових runtime-залежностей, зберігає
чистий DI і не тягне в бібліотеку Fastify, `node:sqlite` чи ALS.

Правила, зафіксовані рішенням:

- **Межа пакета.** У `packages/tickets/src/` — лише `service.ts` (бізнес-правила), `types.ts` (доменні типи),
  `ports.ts` (`TicketsRepository`, `UsersDirectory`, `Logger`), `errors.ts` (доменні помилки) і `index.ts`
  (єдиний публічний контракт). `package.json#exports` відкриває тільки `"."` → `dist/index.js` +
  `dist/index.d.ts`; глибокі імпорти закриті. Пакет не імпортує `src/**` застосунку.
- **Заборонені залежності.** Усередині пакета немає `fastify`, `node:sqlite`, `node:async_hooks` і `AppError`.
  `node:crypto` (`createHash('sha256')` для `requestHash`) лишається в `service.ts` свідомо: це вбудований
  модуль Node без залежностей (ADR-0001), він не про транспорт/БД/ALS; інжектувати `hash`-порт поки що
  відмовились як передчасне ускладнення — переглянути, якщо бібліотека стане runtime-незалежною.
- **DI.** `createTicketsService({ tickets, users, logger })` отримує всі залежності явно; `logger` — окремий
  порт `Logger` з `debug/info/warn/error`, структурно сумісний з `AppLogger`. Сервіс не звертається до
  глобального стану й не знає, звідки логер. Синхронний контракт сервісу збережено (він відповідає
  синхронному `node:sqlite`; перехід на async — окрема широка зміна).
- **Що лишається в застосунку.** `src/modules/tickets/` містить адаптери `tickets.memory.repository.ts` і
  `tickets.sqlite.repository.ts` (разом із мапінгом SQL-рядків), `tickets.routes.ts`, `tickets.schema.ts`,
  плагін `index.ts` і `tickets.error-mapper.ts`. `mapTicketsError` перетворює доменні помилки бібліотеки в
  `AppError` з тими самими `code`, `message`, `details`; `withMappedTicketsErrors` застосовується до сервісу
  в composition root, тому формат відповідей API не змінюється.
- **Logger-адаптер.** `src/app.ts` створює `createRequestLogger()` поверх `getLogger()` і передає його в
  `createTicketsService`. Request-scoped контекст далі працює через ALS; методи адаптера резолвлять логер
  запиту під час виклику, а поза запитом отримують no-op fallback.
- **Амендмент ADR-0002.** Правило «не передавати логер параметром у фабрики сервісів» лишається чинним для
  сервісів застосунку (`users.service.ts` і далі використовує `getLogger()`). Для бібліотеки
  `packages/tickets` логер передається явно через фабрику, бо бібліотека не знає про `AsyncLocalStorage`;
  `node:async_hooks` і далі імпортується лише в `src/core/context.ts` та плагіні, що наповнює контекст.
- **Доменні типи.** Літеральні об'єднання `Role`, `TicketStatus`, `TicketPriority` у пакеті структурно
  збігаються з `src/core/domain.ts` і CHECK-констрейнтами схеми; застосунок передає свої типи без імпорту
  `src/**` у пакет. Розбіжність ловиться компілятором і тестами; спільний `core`-пакет — окремий варіант на
  майбутнє, якщо типи почнуть дублюватися в кількох бібліотеках.
- **Інтеграція.** Корінь отримує `"workspaces": ["packages/*"]` і залежність `"@task-tracker/tickets": "*"`;
  скрипт `build:packages` (`npm run build -w @task-tracker/tickets`) виконується перед кореневим `tsc`, а
  також перед `lint`, `typecheck`, `smoke`, інтеграційними/e2e-тестами, `coverage` і `dev`. У CI крок Build
  переміщено перед Formatting/Lint/Typecheck/Tests, у `.husky/pre-push` — перед smoke/unit/typecheck.
  `Dockerfile` копіює `packages/tickets/package.json` до `npm ci` і `packages/tickets/dist` у runtime.
  `coverage` включає `packages/tickets/src/**/*.ts`; `stryker.config.json` мутує
  `packages/tickets/src/service.ts`, а unit-тести сервісу імпортують джерело пакета напряму й перевіряють
  `TicketsError` (без `statusCode`), щоб мутанти реально перевірялися.
- **Поза цим рішенням.** Оптимізації з baseline (S1: `all` 32.4 % + GC 13.5 % + мапери рядків; S2:
  `withTransaction` 64.8 % / fsync / зайва write-транзакція на replay; S3: `/health` p99 1736 ms; нові індекси
  не потрібні за EXPLAIN) виконуються наступним кроком тим самим харнесом; `reports/perf/baseline/` не
  змінюється.

### Consequences

- Добре, бо межа модуля тепер фізична: `exports` відкриває лише `dist/index.js` + `dist/index.d.ts`, глибокі
  імпорти неможливі, а `git grep` доводить відсутність `fastify`/`node:sqlite`/`node:async_hooks` у пакеті.
- Добре, бо бізнес-правила Tickets не залежать від ALS і HTTP-статусів: unit-тести передають фейкові порти й
  логер явно, без `runWithContext` і без `AppError`.
- Добре, бо API-контракт, статуси, `error.code`, `details`, `requestId` і `Idempotency-Replayed` лишилися
  незмінними: мапер зберігає код/повідомлення/деталі, а наявні integration/e2e-тести проходять без правок.
- Добре, бо нуль нових runtime-залежностей: `node:crypto` вбудований, пакет приватний і локальний; збірка й
  Docker не тягнуть нічого з реєстру, крім наявних залежностей.
- Добре, бо Stryker і coverage і далі покривають сервіс: unit-тести імпортують джерело пакета напряму, а
  `coverage` включає `packages/tickets/src/**/*.ts`.
- Погано, бо з'явилася залежність порядку збірки: перед `typecheck`/`lint`/тестами потрібен `dist` пакета;
  це закрито `build:packages` у скриптах, порядком кроків у CI/pre-push і копіюванням у `Dockerfile`.
- Погано, бо є тонкий шар мапінгу помилок і дублювання літеральних типів із `src/core/domain.ts`; розбіжність
  ловиться компілятором, але потребує дисципліни під час зміни статусів/ролей.
- Погано, бо `node:crypto` робить бібліотеку Node-специфічною; свідомо прийнято зараз (ADR-0001), перегляд —
  якщо з'явиться інший runtime або потреба інжектувати `hash`-порт.
- Погано, бо збірка й Docker ускладнилися: потрібні `packages/tickets/package.json` до `npm ci` і
  `packages/tickets/dist` у runtime; це покрито окремими кроками й перевіркою `docker build`.
- Нейтрально, бо синхронний контракт сервісу збережено; перехід на async-порт (якщо колись буде інший драйвер)
  зачепить усі шари й тести окремою зміною.
- Нейтрально, бо пакет приватний (`private: true`) і не публікується; його споживач — лише цей монорепозиторій.

### Confirmation

- `git grep -nE "fastify|node:sqlite|node:async_hooks" -- packages/tickets/` → порожньо; `git grep -n "AppError"
-- packages/tickets/` → порожньо; `git grep -n "node:crypto" -- packages/tickets/` → лише `src/service.ts`.
- `npm run build:packages` створює `packages/tickets/dist/index.js` і `dist/index.d.ts`;
  `npm run build` збирає пакет і корінь; `npm run lint`, `npm run typecheck`, `npm test` — зелені.
- Unit-тести `test/unit/tickets.service.test.ts` імпортують `../../packages/tickets/src/index.js` і перевіряють
  `error instanceof TicketsError && error.code === code && !('statusCode' in error)`.
- `test/support/fakes.ts` використовує порти з публічного контракту пакета; `test/integration/tickets.repository.test.ts`
  типізується через `@task-tracker/tickets`, а `src/modules/tickets/` містить лише адаптери, роути, схеми,
  плагін і мапер помилок.
- `git grep -n "getLogger" packages/tickets/` → порожньо; `git grep -rn "node:async_hooks" src/` → лише
  `src/core/context.ts` і плагін контексту (правило ADR-0002 збережено).
- Наявні integration/e2e-тести помилок і повного API-сценарію проходять без зміни очікуваних статусів/кодів;
  `reports/perf/baseline/` не змінювався.

## Pros and Cons of the Options

### npm workspace `packages/tickets` з власним `dist` і строгим `exports` (обрано)

- Добре, бо межа фізична й перевірювана: окремий `tsconfig`, `dist`, `exports` лише `"."`.
- Добре, бо пакет самодостатній: типи, порти, помилки, сервіс; жодних імпортів `src/**` і жодних
  заборонених модулів.
- Добре, бо DI явний: unit-тести й майбутні споживачі передають залежності самі, без ALS і глобального стану.
- Добре, бо нуль нових runtime-залежностей і сумісність із наявними tooling-ланцюжками після оновлення
  скриптів/CI/Docker.
- Погано, бо потрібен порядок збірки (пакет → корінь) і оновлення CI, pre-push, Dockerfile, coverage, Stryker.
- Погано, бо є шар мапінгу помилок і дублювання літеральних типів із `src/core/domain.ts`.

### Залишити модуль у `src/modules/tickets` і зробити лише внутрішній рефакторинг/DI

- Добре, бо нуль змін у збірці, Docker, CI і lockfile.
- Добре, бо диф менший і швидший для рев'ю.
- Погано, бо немає фізичної межі й публічного контракту: сервіс і далі імпортує `src/core/**` і ALS.
- Погано, бо неможливо перевикористати бізнес-правила поза застосунком і неможливо перевірити `grep`-ом
  відсутність заборонених залежностей.

### Локальна тека `packages/tickets` без workspace-пакета (відносні імпорти джерела)

- Добре, бо не треба змінювати `package.json`/lockfile і збирати пакет окремо.
- Нейтрально, бо імпорт джерела працює під `tsx`, але не дає справжнього контракту.
- Погано, бо немає `exports`, глибокі імпорти лишаються відкритими, а `tsc`/`rootDir` конфліктують із
  файлами поза `src`; Node не резолвить джерело в продакшн-збірці.

### Винести в пакет разом із сервісом ще адаптери й HTTP-шар (або спільний `core`-пакет)

- Добре, бо менше шарів мапінгу: помилки й типи жили б в одному місці.
- Погано, бо бібліотека почала б знати про `fastify`, `node:sqlite` і HTTP-статуси — прямо суперечить меті.
- Погано, бо спільний `core`-пакет — ширший обсяг (міграція users, db, plugins) і виходить за межі кроку
  винесення Tickets.

### Опублікувати пакет у npm-реєстр як зовнішню залежність

- Добре, бо версіонування й споживання були б стандартними для зовнішніх пакетів.
- Погано, бо для одного застосунку це зайвий релізний процес, токени й мережева залежність збірки.
- Погано, бо суперечить мінімуму залежностей і бюджету проєкту (ADR-0001); локальний workspace простіший.

## More Information

- Специфікація: [`docs/specs/spec-05.md`](../specs/spec-05.md).
- Реалізація: `packages/tickets/src/{index,service,types,ports,errors}.ts`, `packages/tickets/package.json`,
  `packages/tickets/tsconfig.json`; адаптери й мапер — `src/modules/tickets/`; composition root —
  `src/app.ts` (`createRequestLogger`, `withMappedTicketsErrors`).
- Пов'язані рішення: ADR-0001 (`node:sqlite`, мінімум залежностей), ADR-0002 (ALS; амендовано в частині
  логера в бібліотеці), ADR-0003 (сирий SQL у адаптерах), ADR-0005 (міграції; нових індексів за цим кроком
  не додаємо).
- Baseline і профілі: `reports/perf/baseline/` (S1/S2/S3, профіль, EXPLAIN); харнес — `scripts/bench/`.
- Переглянути рішення, якщо: з'явиться другий споживач Tickets або потреба в async-порту; типи почнуть
  дублюватися ще в одному пакеті (тоді — спільний `core`-пакет); бібліотека має працювати не в Node
  (тоді — інжектований `hash`-порт замість `node:crypto`); з'явиться потреба публікувати пакет зовні.
