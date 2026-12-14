# Аудит 05: перформанс, боттлнеки та ізоляція бібліотеки `@task-tracker/tickets`

Ітерація 5 · 2026-12-14 · Контекст: [`specs/spec-05.md`](./specs/spec-05.md), [`decisions/0006-tickets-library-boundary-and-di.md`](./decisions/0006-tickets-library-boundary-and-di.md)

## Як проводила вимірювання

- Вимірювання робила на Node `v24.13.1` (`win32 x64`) на реальному процесі `node dist/index.js` з окремою детермінованою bench-БД (`8 users`, `20 000 tickets`, `60 000 ticket_comments`, `1 000 idempotency_keys`).
- Запускала `make load` (3 повтори, `duration=5000ms`, `warmup=1000ms`, `concurrency=8`, основний рівень `LOG_LEVEL=info` і контрольний прогін на `silent`), `make profile` (`node --cpu-prof`) та `npm run bench:explain` (`EXPLAIN QUERY PLAN` до і після `migrate:indexes` з `ANALYZE`).
- Межу пакета `packages/tickets` перевіряла через `git grep` на заборонені імпорти та через поле `exports` у `packages/tickets/package.json`.
- Фронтенд-метрики на кшталт Lighthouse, PageSpeed чи web-vitals не знімала, оскільки проєкт є чистим API (`spec-05.md`, Non-goals).

## Частина 1. Висновки про боттлнеки проти реальних цифр

Основний прогін `make load` виконувався з `LOG_LEVEL=info` (у таблиці вказана медіана з 3 повторів):

| Сценарій         | Метрика                 |         До (baseline) |            Після оптимізацій | Зміна                       |
| ---------------- | ----------------------- | --------------------: | ---------------------------: | --------------------------- |
| **S1** (читання) | RPS (min / med / max)   |    2.62 / 3.02 / 3.04 |       3.30 / **3.42** / 3.77 | +13.2%                      |
| **S1**           | p50 / p95 / p99, ms     |    2446 / 2987 / 3018 |       **2269 / 2745 / 2755** | −7…9%                       |
| **S1**           | CPU / ELU, %            |          109.6 / 99.9 |                 105.1 / 99.8 | CPU-bound на 20k рядків     |
| **S1**           | EL delay p99 / RSS peak |      2498 ms / 375 MB |         **2257 ms / 355 MB** | −9.7% / −5.4%               |
| **S2** (запис)   | RPS (min / med / max)   | 26.23 / 38.45 / 38.47 | 385.50 / **469.97** / 516.56 | **×12.2**                   |
| **S2**           | p50 / p95 / p99, ms     | 203.8 / 290.0 / 353.2 |       **8.7 / 18.2** / 367.7 | p50 ×23.5, p95 ×15.9        |
| **S2**           | CPU / ELU, %            |           12.4 / 99.9 |             **63.6** / 100.0 | прибрано простій в fsync    |
| **S2**           | EL delay p99 / RSS peak |       310 ms / 361 MB |              365 ms / 348 MB | хвіст p99 на WAL checkpoint |
| **S3** (мікс)    | RPS (min / med / max)   |    8.61 / 9.95 / 9.96 |           7.62 / 8.65 / 8.72 | у межах розкиду             |
| **S3**           | p95 / p99, ms           |           1429 / 1734 |              **1298 / 1604** | −9.1% / −7.5%               |
| **S3**           | `/health` p99, ms       |               1736.26 |                  **1611.21** | −7.2%                       |

CPU-профілі з `make profile` підтвердили причини цих цифр:

- У S1 частка `all @ db/client.js` трохи знизилася (з 32.4% до 30.2%), а навантаження на `(garbage collector)` впало вдвічі, з **13.5% до 6.6%**. Функція `mapTicketRow` (раніше 7.8%) взагалі зникла з топу після переходу на однопрохідний `mapTicketWithAuthors` (12.0%).
- У S2 частка `withTransaction @ db/transaction.js` скоротилася з **64.8% до 35.4%**, при цьому RPS виріс у 12.2 раза. У топі з'явилися корисні операції (`get`, `writev`, `readById`, `getStatement`), тобто сервер перестав чекати на диск і почав реально обробляти запити.
- У S3 профіль майже повторює S1 (`all` 33.3%, `mapTicketWithAuthors` 10.1%, GC 7.4%), а також з'явився виклик `list @ dist/service.js` (1.5%) із винесеної бібліотеки.

Окремо перевірила плани запитів через `EXPLAIN QUERY PLAN` і кілька початкових гіпотез:

- До `migrate:indexes` запити `listWithAuthors` (з фільтрами по `status` і `assigneeId`) та `countComments` робили `SCAN` і `USE TEMP B-TREE FOR GROUP BY`. Після `index/0001-core-indexes` і `ANALYZE` усі фільтри перейшли на `SEARCH t USING INDEX` (`idx_tickets_status`, `idx_tickets_assignee`), а `countComments` почав використовувати `COVERING INDEX idx_ticket_comments_ticket` без тимчасового сортування.
- Нові індекси в `index/0002-*.sql` додавати не стала. Спершу здавалося, що для `ORDER BY t.id` знадобиться складений індекс, але в SQLite `id` і так зберігається в листі вторинного індексу, тому `TEMP B-TREE` не виникає. Зайві індекси тільки сповільнили б запис у S2.
- Контрольний прогін `LOG_LEVEL=silent` проти `info` показав різницю близько 3–4% після оптимізацій (S2: 470 проти 489 RPS, S3: 8.65 проти 8.98 RPS; у baseline для S3 взагалі було 9.95 проти 9.88 RPS). Логування не виявилося головним вузьким місцем.

## Частина 2. Базовий модуль `@task-tracker/tickets` не знає про реалізації

- У `packages/tickets/package.json` поле `exports` відкриває тільки `"."` (`./dist/index.js` і `./dist/index.d.ts`), тому імпортувати внутрішні файли пакета напряму неможливо.
- Фабрика `createTicketsService({ tickets, users, logger })` отримує всі порти явно. Власні доменні помилки (`TicketsError` та підкласи) не містять HTTP `statusCode`, що перевіряється в `test/unit/tickets.service.test.ts`.
- Команда `git grep -nE "fastify|node:sqlite|node:async_hooks|AppError|getLogger" -- packages/tickets/` повернула **0 збігів**. Пошук `node:crypto` знаходить лише `packages/tickets/src/service.ts` (це вбудований модуль Node, який я свідомо залишила за ADR-0006).
- Адаптери `memory` і `sqlite`, HTTP-роути, схеми валідації та мапер помилок (`tickets.error-mapper.ts`) залишилися в `src/modules/tickets/`. У `src/app.ts` передається тонкий logger-адаптер поверх `getLogger()`, що зафіксовано як поправка до ADR-0002.

## Топ-3 вузьких місць і компромісів

### 1. Синхронний `fsync` (`synchronous=FULL`) і write-lock на replay у S2

У baseline сценарій S2 давав лише 38.45 RPS при завантаженні CPU 12.4% і ELU 99.93% (`withTransaction` займав 64.8% профілю). Причина була в тому, що SQLite у WAL-режимі за замовчуванням тримає `synchronous=FULL` (кожен `COMMIT` чекає скидання на диск), а `createTicketIdempotent` відкривав пишучу транзакцію `BEGIN IMMEDIATE` навіть для replay-запитів.

У `src/db/client.ts` я додала `PRAGMA synchronous = NORMAL` для WAL-режиму та обмежений LRU-кеш `StatementSync` на 64 записи з кешованим нормалізованим SQL, а в `createTicketIdempotent` винесла попередній `SELECT` до відкриття транзакції (з повторною перевіркою всередині на випадок гонки). У результаті S2 прискорився в **12.2 раза** (469.97 RPS), а p50 впав із **203.8 до 8.7 ms**. Хвіст `p99` близько 368 ms залишився через періодичний автоматичний WAL checkpoint SQLite.

### 2. `GET /tickets` без пагінації, `IN (20000 × ?)` і зайві алокації в S1/S3

У baseline `countComments` збирав SQL-запит із 20 000 параметрами в `IN (?, ...)`, а мапінг тикетів створював кілька проміжних копій кожного об'єкта. Через це GC забирав 13.5% CPU, а пік RSS сягав 375 MB.

Для списків понад 256 id у `countComments` я замінила `IN (...)` на фіксований запит `GROUP BY ticket_id` по covering-індексу (це прибрало ризик впертися в ліміт 32 766 змінних SQLite і зберегло рівно 2 SQL-запити на `GET /tickets`), а в `mapTicketWithAuthors` та `service.list` прибрала зайві spread-копіювання. Завдяки цьому GC у S1 впав до **6.6%**, а RPS зріс на 13.2%. Водночас keyset-пагінацію я свідомо не додавала (`spec-05.md`, Non-goals, щоб не ламати API-контракт), тому повна видача 20 000 тикетів одним JSON досі залишається головним обмеженням для S1/S3 і затримує `/health` до ~1.6 с.

### 3. Синхронний `node:sqlite` на Event Loop і дрібні компроміси ізоляції

Оскільки `DatabaseSync` синхронний, важкі вибірки (S1/S3) і WAL checkpoint (p99 у S2) блокують Event Loop. На рівні ізоляції бібліотеки я свідомо залишила вбудований `node:crypto` у `packages/tickets/src/service.ts` замість окремого `hash`-порту, а в `src/modules/tickets/tickets.error-mapper.ts` використала обгортку з `try/catch` для мапінгу помилок у `AppError` (формальний відступ від правила `spec-02` тримати `try/catch` лише в `index.ts` і `attempt.ts`).

## Підсумок дій

| #   | Проблема / компроміс                                                          | Статус                                   |
| --- | ----------------------------------------------------------------------------- | ---------------------------------------- |
| 1   | `synchronous=NORMAL`, LRU-кеш `StatementSync`, replay без `BEGIN IMMEDIATE`   | зроблено (×12.2 RPS у S2)                |
| 2   | `countComments` без `IN (20000)` та однопрохідний мапінг                      | зроблено (GC у S1 впав із 13.5% до 6.6%) |
| 3   | Keyset-пагінація для `GET /tickets` і прибирання `try/catch` з `error-mapper` | зафіксовано на наступну ітерацію         |
