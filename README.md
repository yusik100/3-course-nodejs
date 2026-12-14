# Task Tracker API

Спрощена версія системи трекінгу задач (аналог Jira), розроблена як модульний моноліт. Проєкт дозволяє клієнтам створювати заявки, а агентам - брати їх у роботу та комунікувати через коментарі.

## Поточний стан

Реалізовано робочий API (ітерація 2, [`docs/specs/spec-02.md`](docs/specs/spec-02.md)): користувачі, тикети, зміна
статусів, призначення виконавця й коментарі. Той самий код працює на двох драйверах — `memory` (прототип без БД) і
`sqlite` (вбудований `node:sqlite`, типово). Шари розділені: роути → сервіси → репозиторії; SQL-запити живуть лише в
репозиторіях, а версійовані міграції (`src/db/migrations/`, таблиця `schema_migrations`) і health-check (`SELECT 1`) —
у `src/db/`. Схему накочує раннер (`migrate:schema`), демо-дані додає окрема команда `db:seed`. Є `GET /version` зі
SHA задеплоєного коміта, один глобальний обробник помилок, наскрізний `X-Request-Id` через `AsyncLocalStorage`,
ідемпотентне створення тикетів (`Idempotency-Key`) і ретраї на зайняту БД. JWT, хешування пароля й RBAC — наступні
ітерації.

Рішення зафіксовані в ADR: [`0001-use-node-sqlite`](docs/decisions/0001-use-node-sqlite.md),
[`0002-async-local-storage-for-request-context`](docs/decisions/0002-async-local-storage-for-request-context.md),
[`0003-raw-sql-with-sql-template-tag`](docs/decisions/0003-raw-sql-with-sql-template-tag.md),
[`0004-ci-cd-and-hosting`](docs/decisions/0004-ci-cd-and-hosting.md),
[`0005-migration-strategy`](docs/decisions/0005-migration-strategy.md),
[`0006-tickets-library-boundary-and-di`](docs/decisions/0006-tickets-library-boundary-and-di.md).

Бізнес-правила Tickets винесено в локальну workspace-бібліотеку [`@task-tracker/tickets`](packages/tickets)
(`packages/tickets`, ADR-0006): сервіс, доменні типи, порти (`TicketsRepository`, `UsersDirectory`, `Logger`)
і доменні помилки без HTTP-статусів. Адаптери (`memory`/`sqlite`), роути, схеми й мапер помилок у `AppError`
лишилися в `src/modules/tickets/`; пакет споживається через строгий `exports` (`dist/index.js` +
`dist/index.d.ts`).

## Ендпоінти

`X-User-Id: <id>` обовʼязковий для `POST /tickets`, `PATCH /tickets/:id/status`, `PATCH /tickets/:id/assignee` і
`POST /tickets/:id/comments`; решта ендпоінтів працює без нього. Для `POST /tickets` додатково обовʼязковий
`Idempotency-Key` (UUID).

| Метод і шлях                        | Призначення                                                           |
| ----------------------------------- | --------------------------------------------------------------------- |
| `GET /health`                       | стан застосунку й активний драйвер                                    |
| `GET /version`                      | SHA задеплоєного коміта (`GIT_SHA`/`RENDER_GIT_COMMIT`, фолбек `dev`) |
| `POST /users`                       | створити користувача                                                  |
| `GET /users`, `GET /users/:id`      | список / один користувач                                              |
| `PATCH /users/:id`                  | змінити `role` та/або `displayName`                                   |
| `POST /tickets`                     | створити тикет (`Idempotency-Key`)                                    |
| `GET /tickets`                      | список із авторами й лічильником коментарів                           |
| `GET /tickets/:id`                  | деталі тикета разом із коментарями                                    |
| `PATCH /tickets/:id/status`         | `new → in_progress → resolved`, reopen                                |
| `PATCH /tickets/:id/assignee`       | призначити/зняти виконавця (лише `agent`)                             |
| `GET`, `POST /tickets/:id/comments` | коментарі до тикета                                                   |

### Формат помилок

Усі помилки мають однаковий конверт; стектрейс назовні не віддається:

```json
{
  "error": { "code": "NOT_FOUND", "message": "Ticket 42 not found", "details": { "id": 42 } },
  "requestId": "3f0c9a52-…"
}
```

`details` — опційне поле, `requestId` дублює заголовок `X-Request-Id`.

| HTTP | `code`                                                                                     |
| ---- | ------------------------------------------------------------------------------------------ |
| 400  | `VALIDATION_FAILED`                                                                        |
| 401  | `UNAUTHORIZED`                                                                             |
| 403  | `FORBIDDEN`                                                                                |
| 404  | `NOT_FOUND`                                                                                |
| 409  | `EMAIL_TAKEN`, `IDEMPOTENCY_KEY_REUSED`, `INVALID_STATUS_TRANSITION`, `ASSIGNEE_NOT_AGENT` |
| 500  | `INTERNAL_ERROR`                                                                           |
| 503  | `DB_UNAVAILABLE`                                                                           |

Повтор `POST /tickets` із тим самим ключем і тим самим тілом повертає збережену відповідь зі статусом 201 і
заголовком `Idempotency-Replayed: true`; той самий ключ з іншим тілом — 409 `IDEMPOTENCY_KEY_REUSED`.

Відоме обмеження: для помилок розбору тіла або типу вмісту (Fastify `FST_ERR_CTP_*` — битий JSON, порожнє тіло,
невірний `content-type`) у полі `code` приходить фреймворковий код, а не `VALIDATION_FAILED`; нормалізацію
заплановано окремою зміною.

## Змінні середовища

| Змінна              | Типово              | Опис                                                               |
| ------------------- | ------------------- | ------------------------------------------------------------------ |
| `PORT`              | `3000`              | порт HTTP-сервера                                                  |
| `HOST`              | `0.0.0.0`           | хост HTTP-сервера                                                  |
| `DB_DRIVER`         | `sqlite`            | `sqlite` або `memory`                                              |
| `DB_PATH`           | `./task-tracker.db` | шлях до файлу SQLite (для `memory` ігнорується)                    |
| `LOG_LEVEL`         | `info`              | рівень логів pino                                                  |
| `GIT_SHA`           | —                   | SHA задеплоєного коміта для `GET /version`                         |
| `RENDER_GIT_COMMIT` | —                   | SHA від Render; вживається, якщо `GIT_SHA` порожній (фолбек `dev`) |

## Технологічний стек

- **Runtime:** Node.js 24+ (ESM) — `engines: ">=24.13.0"`
- **Фреймворк:** Fastify
- **Мова:** TypeScript
- **Workspace-бібліотека:** `@task-tracker/tickets` (`packages/tickets`, npm workspaces; збірка — `npm run build:packages` або `npm run build`)
- **База даних:** SQLite через вбудований `node:sqlite` (у Node 24 — ще experimental, очікується `ExperimentalWarning`; див. ADR-0001, `docs/decisions/`)
- **SQL:** сирий SQL через `sql-template-tag` (0 транзитивних залежностей; ADR-0003)
- **Тести:** `node:test` + `tsx`; `unit/` (сервіси на фейках), `integration/` (репозиторії та файловий SQLite), `e2e/` (реальний HTTP + `fetch()`)
- **Інструменти якості коду:** ESLint (Flat Config), Prettier, Husky, lint-staged

## Як розпочати роботу

### Попередні вимоги

- [Node.js](https://nodejs.org/) версії 24.13.0 або вище (потрібен вбудований модуль `node:sqlite`).
- [GNU Make](https://www.gnu.org/software/make/) — необов'язково, лише для команд `make ...`.

### Встановлення та запуск

1. **Клонування репозиторію та встановлення залежностей:**

   ```bash
   git clone https://github.com/yusik100/3-course-nodejs.git
   cd 3-course-nodejs
   npm install   # або make install
   ```

2. **Запуск у режимі розробки (з гарячим перезавантаженням):**

   ```bash
   npm run dev
   ```

   Сервер запуститься за адресою http://localhost:3000, БД — файл `./task-tracker.db` (він у `.gitignore`).

3. **Збірка проєкту для продакшену:**

   ```bash
   npm run build   # або make build
   npm start
   ```

   `npm run build` спершу збирає workspace-пакет `@task-tracker/tickets` у `packages/tickets/dist`
   (`npm run build:packages`), а потім компілює `src/` у `dist/` і **рекурсивно копіює
   `src/db/migrations/` у `dist/db/migrations/`**: `tsc` не переносить не-TS файли, а без міграцій
   `npm start` не зможе ініціалізувати БД. Корінь імпортує пакет за іменем через `exports`, тому `lint`,
   `typecheck`, `smoke`, тести, `coverage` і `dev` також спершу збирають пакет (`build:packages`).

### Команди для якості коду

Git-хуки перевіряють код автоматично: перед комітом для змінених файлів запускаються ESLint і Prettier, перед
пушем — build, smoke, unit-тести і typecheck. Ті самі перевірки можна запустити вручну: `npm run smoke`,
`npm run test:unit`, `npm run lint`, `npm run lint:fix`, `npm run format`, `npm run format:check`,
`npm run typecheck` (або `make smoke`, `make lint`, `make format`, `make typecheck`).

`npm run smoke` — швидкий мінімальний smoke-тест (`GET /health`). Повний набір — `npm test` / `make test`:
`unit/` (бізнес-правила на ручних фейках), `integration/` (репозиторії та `src/db/**` на реальному файловому SQLite
у тимчасовій теці) і `e2e/` (реальний HTTP-сервер на `port: 0` + `fetch()`). Покриття гілок — `npm run coverage` /
`make coverage`; мутаційне тестування — `npm run mutation` / `make mutation` (Stryker, звіт у `reports/mutation/`).

### Бенчмарк і профілювання

Вимірювання виконуються на реальному `node dist/index.js` і окремій bench-БД (20 000 tickets, ~60 000 comments,
8 users, ~1 000 idempotency keys), яка детерміновано генерується під `reports/perf/` (gitignored) і не чіпає
`task-tracker.db`, `db:seed` чи старт застосунку:

| Команда                 | Що робить                                                                                                                                                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `make load`             | S1 (читання) / S2 (конкурентний запис) / S3 (змішаний + `/health`), 3 повтори min/median/max; RPS, p50/p95/p99, CPU/ELU, Event Loop lag, RAM; `info` + контрольний `silent`; звіт у `reports/perf/load-report.md` і `.json` |
| `make profile`          | CPU-профіль сервера під навантаженням (`node --cpu-prof`) у `reports/perf/profiles/*.cpuprofile`; звіт `profile-report.md` / `.json`                                                                                        |
| `npm run bench:explain` | `EXPLAIN QUERY PLAN` + row counts до/після `migrate:indexes` на копії bench-БД (`reports/perf/explain.md` / `.json`)                                                                                                        |
| `npm run bench:seed`    | перегенерувати шаблон bench-БД вручну                                                                                                                                                                                       |

`make load` і `make profile` самі збирають `dist` і створюють шаблон bench-БД за потреби. Налаштування —
змінні `BENCH_REPEATS`, `BENCH_DURATION_MS`, `BENCH_WARMUP_MS`, `BENCH_CONCURRENCY`, `BENCH_HEALTH_INTERVAL_MS`,
`BENCH_LOG_LEVEL`; для профілю — `BENCH_SCENARIO=S1|S2|S3`, `BENCH_PROFILE_DURATION_MS`. Baseline-цифри й
висновки зафіксовані в [ADR-0006](docs/decisions/0006-tickets-library-boundary-and-di.md).

### Міграції БД

Схема живе у версійованих SQL-міграціях (`src/db/migrations/`, таблиця `schema_migrations`; див.
[`docs/decisions/0005-migration-strategy.md`](docs/decisions/0005-migration-strategy.md)). Кроки розділені навмисно,
щоб важкі операції не потрапляли в старт контейнера:

| Команда                   | Що робить                                     | Коли запускати                                                      |
| ------------------------- | --------------------------------------------- | ------------------------------------------------------------------- |
| `npm run migrate:schema`  | швидкі DDL-міграції структури                 | при старті контейнера (`entrypoint.sh`) і локально після змін схеми |
| `npm run migrate:indexes` | `CREATE INDEX` окремим кроком                 | вручну або окремим job-ом, **ніколи** на старті                     |
| `npm run migrate:data`    | ідемпотентний backfill даних                  | вручну, поза startup-шляхом                                         |
| `npm run db:seed`         | демо-дані: 3 користувачі, 3 тикети, коментарі | локально або на стейджі вручну, **не** на старті                    |

Те саме через `make`: `make migrate-schema`, `make migrate-indexes`, `make migrate-data`, `make seed`. Повторний запуск
безпечний: застосовані версії пропускаються, тому команда нічого не змінює.

### Docker і стейдж

Образ збирається з `Dockerfile` (multi-stage, `node:24.13-slim`, рантайм без devDependencies, `USER node`), а
`scripts/entrypoint.sh` перед стартом накочує DDL-міграції схеми:

```bash
docker build -t task-tracker-api .
docker run --rm -p 3000:3000 -e GIT_SHA="$(git rev-parse --short HEAD)" task-tracker-api
curl -s localhost:3000/health   # {"status":"ok",...}
curl -s localhost:3000/version  # {"sha":"<коміт>"}
```

Стейдж описано в [`render.yaml`](render.yaml): free web service з Docker-образу, `healthCheckPath: /health`,
`autoDeployTrigger: 'off'` — деплой запускає GitHub Actions після зеленого CI, а Render не деплоїть по пушу.
Persistent disk не використовується, тому БД на стейджі ефемерна (див. ADR-0004).

### CI/CD

- **`CI`** ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) — на `pull_request` і `push` у `main`: `npm ci`,
  `npm run build`, `npm run format:check`, `lint`, `typecheck`, `npm test` (unit + integration + e2e) і `commitlint`
  на діапазоні комітів PR (`base.sha..head.sha`). Build іде першим, бо `dist/` workspace-пакета
  `@task-tracker/tickets` потрібен для typecheck/lint/тестів. Job `ci` — обов'язковий status check у ruleset на
  `main`, тому мердж без зеленого прогону неможливий, а прямі пуші в `main` заборонені.
- **`Deploy`** ([`.github/workflows/deploy.yml`](.github/workflows/deploy.yml)) — після успішного `CI` на `main`
  викликає секретний Render deploy hook (`RENDER_DEPLOY_HOOK_URL` у Secrets) і чекає, доки стейдж почне віддавати
  SHA цього коміта через `GET /version`. Ні SSH, ні доступів до БД у CI немає.
- **Повідомлення комітів** — Conventional Commits ([`commitlint.config.js`](commitlint.config.js)); локально їх
  перевіряє хук `.husky/commit-msg`, тому неможливо закомітити те, що потім упаде в CI.

### Швидкий сценарій через curl

```bash
npm run dev                                   # http://localhost:3000, DB_DRIVER=sqlite

# 1. Створюємо користувача. id беремо з відповіді: у прикладі нижче — свіжа БД, тому id=1.
curl -s -X POST localhost:3000/users -H 'content-type: application/json' \
  -d '{"email":"ann@example.com","displayName":"Ann","password":"secret123"}'

# 2. Створюємо тикет від імені цього користувача; ключ ідемпотентності — будь-який UUID.
curl -s -X POST localhost:3000/tickets -H 'content-type: application/json' \
  -H 'x-user-id: 1' -H 'idempotency-key: 8f14e45f-ea9c-4b7a-9f1d-6a2b3c4d5e6f' \
  -d '{"title":"Broken printer"}'

# 3. Повтор того самого запиту: той самий тикет, статус 201 і Idempotency-Replayed: true.
curl -s -i -X POST localhost:3000/tickets -H 'content-type: application/json' \
  -H 'x-user-id: 1' -H 'idempotency-key: 8f14e45f-ea9c-4b7a-9f1d-6a2b3c4d5e6f' \
  -d '{"title":"Broken printer"}'

# 4. Список тикетів із авторами та лічильником коментарів.
curl -s localhost:3000/tickets
```
