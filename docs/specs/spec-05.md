# Spec 05: Виміряний боттлнек і винесення Tickets у бібліотеку з чистим DI

Ітерація 5 · Статус: draft · 2026-12-14 · Шаблон: `standards/spec-format.md`

## Context

- **Problem:** продуктивність сервісу ніколи не вимірювалась (ADR-0002 прямо фіксує, що overhead ALS не міряли),
  а модуль `src/modules/tickets` змонтований у моноліті: сервіс знає про ALS (`getLogger`), про HTTP-помилки зі
  `statusCode` (`core/errors`) і про `core/domain`; бізнес-правила Tickets неможливо перевикористати поза
  застосунком, і немає даних, що саме гальмує реальний процес `node dist/index.js`.
- **Current behavior:** `GET /tickets` тягне всі рядки двома запитами (`listWithAuthors` + `countComments` з
  `IN (...)`), `src/db/client.ts` перепарсює SQL на кожен виклик і навіть при вимкненому `debug` формує
  `describe(query)` та об'єкти лог-полів; `src/app.ts:42` містить зайвий `const unused = 'test'`; є unit,
  integration, e2e-тести, Stryker, CI, Dockerfile, версійовані міграції (spec-03, spec-04).
- **Users or systems affected:** автор і рев'юер (потрібні відтворювані цифри до/після), споживач API (контракт і
  латентність не мають погіршитися), майбутні споживачі бібліотеки Tickets.

## Goal

- **The smallest useful outcome:** на реальному `node dist/index.js` зняті відтворювані baseline-виміри S1/S2/S3
  (3 повтори, min/median/max) на окремій bench-БД, знайдений за даними боттлнек виправлено (2–3 проблеми за
  профілем/EXPLAIN), сервіс Tickets винесено в `packages/tickets` з чистим DI і строгим контрактом `index.ts`, а
  повторні виміри показують реальне покращення без регресій по RAM, тестах і API; рішення — в ADR-0006.

## Scope

- **In scope:** окремий скрипт наповнення bench-БД (не `db:seed` і не старт); харнес S1/S2/S3 з метриками
  RPS, p50/p95/p99, CPU vs очікування, Event Loop lag і RAM; `make load` і `make profile` (`node --cpu-prof`);
  DB-прогін `EXPLAIN QUERY PLAN` + row counts до/після `migrate:indexes` (+`ANALYZE`) на тому самому bench-файлі;
  `packages/tickets` через npm workspaces; рефакторинг боттлнеків (SQL, індекси, кеш стейтментів, логування);
  нова index-міграція `src/db/migrations/index/0002-*.sql`; ADR-0006; README; перший крок — прибрати `const unused`.
- **Allowed write paths:** `packages/tickets/**`, `src/modules/tickets/**`, `src/app.ts`, `src/core/**`,
  `src/db/**`, `src/plugins/**`, `scripts/**`, `test/**`, `stryker.config.json`, `package.json`,
  `package-lock.json`, `Makefile`, `tsconfig.json`, `tsconfig.build.json`, `eslint.config.js`,
  `.github/workflows/ci.yml`, `.husky/pre-push`, `Dockerfile`, `.dockerignore`, `docs/**`, `README.md`, `.gitignore`.
- **Read-only context:** `standards/**`, `src/index.ts`, `src/config/env.ts`, `render.yaml`,
  `docs/specs/spec-01…04.md`, `docs/decisions/0001…0005`.

## Technical Implementation (Адаптивний розділ)

**1. Bench-дані.** `scripts/bench/seed.ts` (окремий npm-скрипт) детерміновано створює окрему bench-БД:
20 000 tickets, ~60 000 comments, 5–10 users (client/agent/admin), ~1 000 idempotency keys; файл gitignored
(`*.db`), схема — `migrate:schema` без індексів. `db:seed` і startup-шлях не змінюються. Ризик ліміту SQLite
~32 766 змінних у `countComments` тримаємо в голові й закриваємо рефакторингом, а не розміром baseline.

**2. Сценарії й прогін.** S1 — читання: `GET /tickets` (без фільтра, `?status=`, `?assigneeId=`) + `GET /tickets/:id`;
S2 — конкурентний запис: `POST /tickets` з `Idempotency-Key` (новий ключ + replay) і `POST /tickets/:id/comments`;
S3 — змішаний трафік + паралельний `GET /health`. Харнес — на `node:http` (keep-alive, без нових залежностей,
ADR-0001): warm-up, фіксовані concurrency і тривалість, 3 повтори з відновленням bench-БД із шаблону між
повторами (щоб S2 не міняв стан), звіт min/median/max → JSON + markdown у gitignored `reports/perf/`.
Основний прогін — `LOG_LEVEL=info` (як прод) + один контрольний `LOG_LEVEL=silent`, щоб бачити ціну логів.

**3. Метрики.** RPS, p50/p95/p99, error rate; CPU vs очікування через preload-probe у процесі сервера
(`node --import scripts/bench/probe.mjs … dist/index.js`): `process.cpuUsage()`,
`performance.eventLoopUtilization()`, `monitorEventLoopDelay()`, `process.memoryUsage()` (rss/heapUsed/external);
паралельний `GET /health` p99 — клієнтський проксі lag-у.

**4. Профіль і EXPLAIN.** `make profile` запускає `node --cpu-prof --cpu-prof-dir=reports/perf/profiles
dist/index.js` під навантаженням (коректна зупинка через probe, щоб профіль записався) → `.cpuprofile`. Окремий
DB-прогін: `EXPLAIN QUERY PLAN` для `listWithAuthors`, `countComments`, `get` + кількість рядків у таблицях до і
після `migrate:indexes` (+`ANALYZE`) на тому самому bench-файлі. Нові індекси — лише `index/0002-*.sql`
(`0001-core-indexes.sql` не редагуємо).

**5. Вибір і рефакторинг.** Боттлнек і 2–3 оптимізації обираються за профілем + EXPLAIN (кандидати:
`countComments` з `IN (...)` → корельований `COUNT`/JOIN; складені індекси `(status, id)` / `(assignee_id, id)`;
statement cache у `db/client.ts` і прибрати eager `describe()` / логування з hot path). Кожна зміна має окремий
замір до/після; API-контракт, статуси, формат помилок, `X-User-Id` і `Idempotency-Key` не змінюються.

**6. Бібліотека.** `packages/tickets` через npm workspaces (`"@task-tracker/tickets": "*"`, не `workspace:*`),
власний tsconfig → `dist`, `package.json#exports` лише `.` (глибокі імпорти закриті). У пакеті — сервіс, типи,
порти (`TicketsRepository`, `UsersDirectory`, `Logger`) і доменні класи помилок без HTTP `statusCode`;
`node:crypto` лишається в бібліотеці (вбудований модуль Node, фіксуємо в ADR). `createTicketsService` приймає
залежності явно (`tickets`, `users`, `logger`) і не знає про fastify, `node:sqlite`, ALS і конкретні реалізації;
адаптери memory/sqlite, роути й схеми лишаються в `src/modules/tickets/`; `src/app.ts` передає logger-адаптер,
що делегує в `getLogger()`. Доменні помилки бібліотеки мапляться в `AppError` у застосунку (відповіді 1:1).

**7. Інтеграція.** `ci.yml` і `.husky/pre-push`: збірка пакета перед `typecheck`/`test`; `Dockerfile`: копіювати
`packages/tickets/package.json` перед `npm ci`, пакет і `dist` — у build/runtime; `coverage`: include
`packages/tickets/src/**/*.ts`; `stryker.config.json`: mutate на шлях пакета, unit-тести імпортують джерело
напряму; root tsconfig включає `scripts/**/*.ts`; `Makefile`: цілі `load`, `profile` + `help`/`.PHONY`; README.

**8. ADR.** `docs/decisions/0006-tickets-library-boundary-and-di.md` за MADR: межа модуля, дизайн DI, амендмент
ADR-0002 (логер явно в бібліотеці, ALS лишається в застосунку), `node:crypto` у бібліотеці.

## Non-goals

- **Explicitly excluded:** фронтенд і метрики Lighthouse/PageSpeed/web-vitals (API-only), переїзд на PostgreSQL чи
  іншу СУБД, зміна `/version`, зміна API-контракту й пагінація `GET /tickets`, prod/hosting/Kubernetes, нові
  runtime-залежності (харнес — на `node:http`), зміни в `standards/**`, `db:seed` і startup-шлях, рефакторинг
  модуля `users`.
- **Dependencies or contracts that must not change:** API-контракти (роути, статуси, тіла й формат помилок,
  `X-User-Id`, `Idempotency-Key`, `Idempotency-Replayed`), `GET /health`, `GET /version`, DDL `0001-init`,
  застосована `index/0001-core-indexes.sql`, `node:sqlite`, `openSqliteClient(path)`, команди
  `make lint/format-check/typecheck/build/test`, наявні unit/integration/e2e-контракти.

## Acceptance Criteria

- [ ] AC-1 (код): `scripts/bench/seed.ts` детерміновано створює окрему bench-БД (20 000 tickets, ~60 000 comments,
      5–10 users, ~1 000 idempotency keys), не чіпає `db:seed` і старт; повторний запуск дає передбачуваний стан.
- [ ] AC-2 (код): `make load` ганяє реальний `node dist/index.js`, виконує S1/S2/S3 по 3 повтори (min/median/max) з
      відновленням стану БД і пише RPS, p50/p95/p99, CPU vs очікування, Event Loop lag, RAM у `reports/perf/`;
      основний прогін `LOG_LEVEL=info` + контрольний `LOG_LEVEL=silent`.
- [ ] AC-3 (код): `make profile` знімає CPU-профіль під навантаженням (`--cpu-prof`) і зберігає `.cpuprofile`; є
      `EXPLAIN QUERY PLAN` + row counts до/після `migrate:indexes` (+`ANALYZE`) на тому самому bench-файлі; нові
      індекси — лише `src/db/migrations/index/0002-*.sql`.
- [ ] AC-4 (код): `packages/tickets` (npm workspace, власний tsconfig → dist, `exports`), публічний контракт —
      `index.ts`; `git grep` у пакеті не знаходить `fastify`, `node:sqlite`, `node:async_hooks`;
      `createTicketsService` отримує `tickets`, `users`, `logger` явно; адаптери, роути й схеми лишилися в
      `src/modules/tickets/`.
- [ ] AC-5 (код): доменні помилки бібліотеки без `statusCode` мапляться в `AppError` у застосунку; статуси,
      `error.code`, `requestId` і `Idempotency-Replayed` не змінилися; unit-тести сервісу оновлені під помилки
      бібліотеки.
- [ ] AC-6 (код + виміри): боттлнек знайдено за профілем/EXPLAIN і виправлено 2–3 проблеми; повторні виміри тим
      самим харнесом показують реальне покращення на знайденому боттлнеку (min/median/max до/після в одному звіті)
      без регресій по RAM і без падіння тестів.
- [ ] AC-7 (код): `ci.yml`, `pre-push`, `Dockerfile`, `coverage` і `stryker.config.json` працюють з workspace-пакетом
      (build перед typecheck; Stryker-тести імпортують джерело); `lint`, `format-check`, `typecheck`, `build`,
      `test`, `smoke` — зелені.
- [ ] AC-8 (код): ADR-0006 за MADR (межа, DI, амендмент ADR-0002, `node:crypto`); README оновлено під `make load`
      і `make profile`; `standards/**` не змінені.

## Evidence

- **Automated tests:** `npm run lint`, `format:check`, `typecheck`, `build`, `npm test`, `npm run smoke`;
  `make load` (таблиця min/median/max до/після), `make profile`;
  `git grep -nE "fastify|node:sqlite|node:async_hooks" -- packages/tickets/` → порожньо; `EXPLAIN QUERY PLAN`.
- **Manual checks:** перегляд `.cpuprofile` у Chrome DevTools (або `node --prof-process`), звіт `reports/perf/`,
  `docker build` + `docker run` + `curl /health`.
- **Logs, screenshots, metrics:** `reports/perf/*.json|md`, `reports/perf/profiles/*.cpuprofile`, вивід EXPLAIN і
  row counts, diff README/ADR-0006.

## Open Questions

- _Відкритих питань немає._ Вирішено під час планування: bench-БД 20 000 tickets / ~60 000 comments / 5–10 users /
  ~1 000 idempotency keys; основний прогін `LOG_LEVEL=info` + контрольний `silent`; без штучних відсотків —
  фіксуємо відтворювані до/після; API і пагінація не змінюються; у пакет — сервіс, типи, порти, помилки, адаптери
  й HTTP лишаються в `src/modules/tickets/`; `node:crypto` лишається в бібліотеці; Logger-порт явно + амендмент
  ADR-0002 в одному ADR-0006; варіант (A) workspace-пакета; нові індекси лише `index/0002-*.sql`;
  `const unused` прибираємо першим кроком; README оновлюємо, `standards/**` не чіпаємо.

> If this spec conflicts with a prompt, this spec wins.
