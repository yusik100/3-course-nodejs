# Spec 04: CI, що реально блокує мердж, публічний стейдж і міграції без простою

Ітерація 4 · Статус: draft · 2026-12-03 · Шаблон: `standards/spec-format.md`

## Context

- **Problem:** усі перевірки живуть лише локально в `.husky/`, обходяться `--no-verify` і жодного разу не
  виконувались на чистому оточенні; `main` приймає прямі пуші; сервіс ніде не розгорнутий; `schema.sql`
  застосовується одним ідемпотентним скриптом (spec-02, §3–§4) — без версій і без розділення DDL, індексів і даних.
- **Current behavior:** `pre-push` (smoke, unit, typecheck, build) зелений локально; `.github/`, `Dockerfile`,
  `.dockerignore`, `scripts/`, `render.yaml` не існують; є `GET /health`, але немає способу дізнатися, який коміт
  задеплоєно, і немає жодного публічного середовища.
- **Users or systems affected:** автор (не може зламати `main`), рев'юер (дивиться на CI замість ручних прогонів),
  зовнішній користувач стейджу (сервіс має відкриватися з інтернету).

## Goal

- **The smallest useful outcome:** PR у `main` неможливо змерджити, поки весь CI не зелений, а кожен пуш у `main`
  після зеленого CI автоматично викочує новий Docker-образ на Render (публічний стейдж), де `GET /health` → 200,
  `GET /version` віддає SHA задеплоєного коміта, а міграції розділені на `schema`/`indexes`/`data`/`seed`;
  вибір інструментів і стратегія міграцій зафіксовані в ADR-0004 і ADR-0005.

## Scope

- **In scope:** GitHub Actions для CI і CD; перевірка conventional-commits (CI + `.husky/commit-msg`); multi-stage
  `Dockerfile` на `node:24.13-slim` + `scripts/entrypoint.sh`; `render.yaml`; версійовані міграції в `src/db/` з
  `schema_migrations` і розділеними командами; `GET /version`; ADR-0004 і ADR-0005.
- **Allowed write paths:** `.github/**`, `Dockerfile`, `.dockerignore`, `.gitattributes`, `render.yaml`,
  `commitlint.config.js`, `scripts/**`, `src/db/**`, `src/config/env.ts`, `src/app.ts`, `test/**`, `package.json`,
  `package-lock.json`, `Makefile`, `docs/**`, `README.md`, `.husky/**`.
- **Read-only context:** `src/modules/**`, `src/plugins/**`, `src/core/**`, `src/index.ts`, `standards/**`,
  `docs/specs/spec-01…03.md`, `docs/decisions/0001…0003`.

## Technical Implementation (Адаптивний розділ)

**1. CI — `.github/workflows/ci.yml`.** Тригери: `pull_request` (усе → `main`) і `push` у `main`. Раннер
`ubuntu-latest`, `permissions: contents: read`, `concurrency` зі скасуванням застарілих прогонів PR, timeout 15 хв.
Кроки послідовні — падіння будь-якого робить job `ci` червоним: `actions/checkout` → `actions/setup-node`
(`node-version: 24`, `cache: npm`) → `npm ci` → `npm run format:check` → `npm run lint` → `npm run typecheck` →
`npm run build` → `npm test` (unit + integration + e2e) → `npx commitlint --from <merge-base з origin/main> --to HEAD`
(лише для `pull_request`). Раннеру не потрібні секрети й доступ до БД staging/prod: усі тести працюють з `:memory:`
і тимчасовими файлами SQLite.

**2. Conventional Commits.** `@commitlint/cli` + `@commitlint/config-conventional` (devDependencies),
`commitlint.config.js` (extends `config-conventional`, `defaultIgnores: true`). Локально `.husky/commit-msg` →
`npx --no -- commitlint --edit "$1"`; у CI той самий конфіг перевіряє **лише коміти PR** (merge-base..HEAD), тому
наявна історія лаб 1–3 лишається як є, а merge-коміти ігноруються через `defaultIgnores`.

**3. Політика мерджу (руками в GitHub UI).** Ruleset/branch protection на `main`: прямі пуші й force-push
заборонені, зміни лише через PR, required status check — `ci` (strict: гілка мусить бути свіжою), 0 bypass-ів.
`git push origin main` з робочої копії відхиляється GitHub-ом.

**4. CD — `.github/workflows/deploy.yml`.** Render Web Service збирається з `Dockerfile` за `render.yaml`
(`plan: free`, `healthCheckPath: /health`, `autoDeploy: false`, без диска), підключений до `main`, публічний URL
`https://<service>.onrender.com`; `PORT` Render передає сам, а `src/config/env.ts` його вже читає. Деплой запускає
GitHub Actions: `workflow_run` після успішного `CI` на `main` →
`curl -fsS -X POST "${{ secrets.RENDER_DEPLOY_HOOK_URL }}"`. Жодного SSH, приватних ключів чи паролів БД у Actions;
єдиний секрет — deploy hook. Далі job опитує `GET https://<service>.onrender.com/version` до збігу з `GITHUB_SHA`
(таймаут → червоний job).

**5. Blue-green через health-gate.** Нова версія не отримує трафік, доки Render не отримає `200 OK` на
`healthCheckPath: /health`; до того трафік тримає попередній інстанс. Якщо контейнер падає на старті (невдала
схема-міграція в `entrypoint.sh`) — новий інстанс не піднімається, стейдж лишається на попередній версії. Контракт
`GET /health` зі spec-02 не змінюється. На free-плані це health-gated rollout (без окремих blue/green інстансів і
без нульового простою при холодному старті).

**6. Контейнеризація.** `Dockerfile`, base `node:24.13-slim` (пінимо, бо `node:sqlite` потребує ≥24.13), стадії:
`deps` (`npm ci`), `build` (`npm ci` + `npm run build`), `runtime` (`npm ci --omit=dev` + `dist/` +
`scripts/entrypoint.sh`). У runtime створюємо `/app/data` через `chown node:node`, працюємо від `USER node` (без root
і без gosu), `DB_PATH=/app/data/task-tracker.db` задається в `render.yaml`; `EXPOSE 3000`. `.dockerignore`:
`node_modules`, `dist`, `test`, `*.db*`, `reports`, `coverage`, `.git`, `.husky`, `docs`, `.github`, `ai`.
`.gitattributes` фіксує `*.sh text eol=lf` (Windows-чекаут не ламає shebang у контейнері). `scripts/entrypoint.sh`
(`set -euo pipefail`): `node dist/db/migrate.js schema` → `exec node dist/index.js`.

**7. Міграції.** `src/db/migrations/NNNN-*.sql` + `src/db/migrate.ts`, таблиця
`schema_migrations(version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`; кожна міграція — в транзакції разом із
записом версії, повторний запуск нічого не робить. Наявний `schema.sql` стає `0001-init.sql` (той самий DDL, без
зміни схеми), тому всі тести (`:memory:` і файловий SQLite) проходять без зміни контрактів, а
`openSqliteClient(path)` зберігає сигнатуру й сам застосовує міграції — подвійний виклик з `entrypoint.sh`
безпечний. `npm run build` тепер **рекурсивно** копіює `src/db/migrations/` у `dist/db/migrations/` (замість одного
`schema.sql`); README оновлюється. Команди: `migrate:schema` — структурні DDL-міграції, єдиний механізм для staging
і prod, виконується в `entrypoint.sh`; `migrate:indexes` — окремий крок `CREATE INDEX`, **ніколи** не на старті
(SQLite не має онлайн-індексів, тому виносимо, щоб на великій базі не ловити цикл «таймаут → падіння → рестарт»);
`migrate:data` — окремий ідемпотентний backfill даних, поза startup-шляхом; `db:seed` — окремий скрипт демо-даних
(`src/db/seed.ts`), не викликається ні з міграцій, ні зі старту. У контейнері міграції запускаються скомпільованим
JS з `dist/`, без `tsx` і devDependencies; у Makefile цілі `migrate-schema`, `migrate-indexes`, `migrate-data`,
`seed`.

**8. `GET /version`.** `src/config/env.ts` додає `gitSha` (`GIT_SHA` → `RENDER_GIT_COMMIT` → `'dev'`), `src/app.ts`
реєструє `GET /version` → 200 `{ "sha": "<sha>" }` без автори й без `X-User-Id`. README (таблиця змінних і
ендпоінтів) оновлюється.

**9. ADR.** MADR 4.0.0: `docs/decisions/0004-ci-cd-and-hosting.md` (GitHub Actions + Docker + Render на free-плані
проти альтернатив) і `docs/decisions/0005-migration-strategy.md` (версійовані SQL-міграції з розділенням
schema/indexes/data проти «одного `schema.sql`» і сторонніх інструментів).

## Non-goals

- **Explicitly excluded:** prod-середовище, PostgreSQL та інші СУБД, Kubernetes, автоматичний rollback БД
  (down-міграції), кілька інстансів і горизонтальне масштабування, preview-деплої на PR, coverage/mutation у CI,
  зміна бізнес-логіки в `src/modules/`, зміни в `standards/**`.
- **Обмеження free-тарифу Render (свідомо прийняте):** persistent disk не використовуємо, тому ФС ефемерна — дані
  стейджу зникають між деплоями; сервіс засинає після простою і прокидається з cold start; рівно один інстанс;
  blue-green — це health-gated rollout, а не окремі blue/green інстанси.
- **Dependencies or contracts that must not change:** API-контракти (роути, формати помилок, `X-User-Id`,
  `Idempotency-Key`), контракт `GET /health`, DDL-семантика схеми, `node:sqlite`, сигнатура `openSqliteClient(path)`,
  команди `make lint/typecheck/build/test`.

## Acceptance Criteria

- [ ] AC-1 (код): `ci.yml` на `pull_request` і `push` у `main`, Node 24, `npm ci`; окремі кроки `format:check`,
      `lint`, `typecheck`, `build`, `npm test` (unit + integration + e2e) і `commitlint` на PR — падіння будь-якого
      робить job `ci` червоним.
- [ ] AC-2 (код): `commitlint.config.js` + `.husky/commit-msg`; локальний коміт із не-conventional повідомленням
      блокується хуком, а CI перевіряє лише коміти PR.
- [ ] AC-3 (руками, GitHub UI): ruleset на `main` — прямі пуші й force-push заборонені, мердж лише через PR і лише
      з зеленим `ci`; `git push origin main` відхиляється.
- [ ] AC-4 (код + руками): `deploy.yml` після зеленого `ci` на `main` викликає секретний Render deploy hook по HTTPS
      (без SSH); `RENDER_DEPLOY_HOOK_URL` — єдиний секрет; у `.github/**` немає доступів до БД чи ключів.
- [ ] AC-5 (руками, Render UI): web service зібраний з `Dockerfile` за `render.yaml` (`plan: free`, `main`,
      Auto-Deploy off, `healthCheckPath=/health`, без диска); з інтернету `GET /health` → 200 і `GET /version` → SHA
      останнього коміта `main`.
- [ ] AC-6 (код): multi-stage `Dockerfile` (`node:24.13-slim`, `USER node`, `/app/data` з `chown node:node`) +
      `scripts/entrypoint.sh` з LF (`.gitattributes`); `docker run` на порожній БД піднімає сервіс і віддає
      `/health` 200.
- [ ] AC-7 (код): версійовані міграції + `schema_migrations`; `migrate:schema`, `migrate:indexes`, `migrate:data`,
      `db:seed` — окремі команди в `package.json` і `Makefile`; повторний запуск нічого не змінює; `npm run build`
      переносить міграції в `dist/db/migrations/`; усі наявні тести зелені на `:memory:` і файловому SQLite без
      зміни контрактів.
- [ ] AC-8 (код): `GET /version` → 200 `{ "sha": … }` з `GIT_SHA`/`RENDER_GIT_COMMIT`/`dev`, покритий тестом.
- [ ] AC-9 (код): ADR-0004 і ADR-0005 за MADR; `make lint`, `make format-check`, `make typecheck`, `make build`,
      `make test` — зелені.

## Evidence

- **Automated tests (код):** `npm run format:check`, `lint`, `typecheck`, `build`, `npm test` локально і в CI
  (посилання на runs); новий `test/integration/version.test.ts` (`/version` + fallback `dev`); тест ідемпотентності
  міграцій (`migrate` двічі → та сама `schema_migrations`, дані на місці); `docker build` + `docker run` +
  `curl /health`, `/version`.
- **Manual checks (руками в GitHub UI):** скрін ruleset із required check `ci`; скрін заблокованої кнопки Merge на
  PR зі зламаним CI; скрін відхиленого `git push origin main`; скрін зеленого `CI` і `Deploy` після мерджу.
- **Manual checks (руками в Render UI):** скрін сервісу (Docker, `main`, Auto-Deploy off, health check, plan free);
  лог деплою з кроками `entrypoint.sh` (`migrate schema`, старт застосунку);
  `curl https://<service>.onrender.com/health` → 200 і `/version` → SHA коміта в `main`; скрін Deploys, де новий
  інстанс отримує трафік лише після 200 від `/health`.
- **Logs, screenshots, metrics:** історія GitHub Actions (зелені `CI`/`Deploy`), логи Render-деплою.

## Open Questions

- _Відкритих питань немає._ Вирішено під час планування: commitlint перевіряє лише коміти PR (історія лаб 1–3 не
  чіпається); Render — free-план без диска, обмеження зафіксовані в Non-goals; контейнер працює від `USER node` з
  `DB_PATH=/app/data/task-tracker.db`.

> If this spec conflicts with a prompt, this spec wins.
