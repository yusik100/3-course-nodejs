# Task Tracker API — базові команди розробки (GNU Make)
#
# Швидкий старт:
#   make install
#   make lint
#   make format

.DEFAULT_GOAL := help

.PHONY: help install build migrate-schema migrate-indexes migrate-data seed smoke test coverage mutation typecheck lint lint-fix format format-check load profile

help:
	@echo Task Tracker API - доступні цілі:
	@echo   make install       - встановити залежності (npm install)
	@echo   make build         - зібрати проєкт у dist/ (tsc)
	@echo   make migrate-schema - застосувати DDL-міграції схеми (як entrypoint.sh у контейнері)
	@echo   make migrate-indexes - створити індекси окремим кроком (ніколи на старті)
	@echo   make migrate-data  - оновити дані окремим кроком (backfill, поза стартом)
	@echo   make seed          - наповнити БД демо-даними (окремо від міграцій і старту)
	@echo   make smoke         - мінімальний smoke-тест (npm run smoke)
	@echo   make test          - усі рівні тестів: unit, integration, e2e
	@echo   make coverage      - звіт покриття гілок (Node coverage)
	@echo   make mutation      - мутаційне тестування (Stryker)
	@echo   make lint          - перевірити код ESLint
	@echo   make lint-fix      - ESLint з автовиправленням (--fix)
	@echo   make format        - відформатувати код Prettier (--write)
	@echo   make format-check  - перевірити форматування, не змінюючи файли
	@echo   make typecheck     - перевірити типи TypeScript (tsc --noEmit)
	@echo   make load          - бенчмарк S1/S2/S3 на node dist/index.js (3 повтори, reports/perf/)
	@echo   make profile       - CPU-профіль сервера під навантаженням (reports/perf/profiles/)

## Встановити залежності (ініціалізує husky через prepare-скрипт)
install:
	npm install

## Скомпілювати проєкт у dist/ (продакшн-збірка)
build:
	npm run build

## Застосувати DDL-міграції схеми (той самий механізм, що в entrypoint.sh на staging і prod)
migrate-schema:
	npm run migrate:schema

## Створити індекси окремим кроком — ніколи на старті контейнера
migrate-indexes:
	npm run migrate:indexes

## Оновити дані окремим кроком (backfill, поза startup-шляхом)
migrate-data:
	npm run migrate:data

## Наповнити БД демо-даними (окремий скрипт, не викликається ні з міграцій, ні зі старту)
seed:
	npm run db:seed

## Прогнати мінімальний smoke-тест (GET /health через app.inject)
smoke:
	npm run smoke

## Запустити всі рівні тестів (unit, integration, e2e)
test:
	npm test

## Сформувати звіт покриття гілок
coverage:
	npm run coverage

## Запустити мутаційне тестування
mutation:
	npm run mutation

## Перевірити код ESLint (без змін у файлах)
lint:
	npm run lint

## Перевірити код ESLint та автоматично виправити те, що можливо
lint-fix:
	npm run lint:fix

## Відформатувати файли проєкту Prettier
format:
	npm run format

## Перевірити форматування, не змінюючи файли
format-check:
	npm run format:check

## Перевірити типи TypeScript
typecheck:
	npm run typecheck

## Бенчмарк S1/S2/S3 на реальному `node dist/index.js` (3 повтори; шаблон bench-БД створюється за потреби)
load: build
	npm run bench:load

## Зняти CPU-профіль сервера під навантаженням (`node --cpu-prof`, артефакти в reports/perf/profiles/)
profile: build
	npm run bench:profile
