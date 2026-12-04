#!/usr/bin/env bash
#
# Старт контейнера (spec-04, §6–§7; ADR-0005).
#
# 1) Накочуємо ЛИШЕ DDL-міграції схеми — швидкий ідемпотентний крок, однаковий для staging і prod.
# 2) Передаємо керування застосунку через `exec`, щоб PID 1 належав Node (сигнали й graceful shutdown).
#
# Індекси (`migrate:indexes`), backfill (`migrate:data`) і seed (`db:seed`) тут НЕ запускаються: у SQLite побудова
# індексу бере write-lock, тому на великій базі це дало б цикл «таймаут health-check → падіння → рестарт», а seed
# на старті засмічував би стейдж демо-даними.
#
# `pipefail` потребує bash, тому shebang — `bash`, а не `sh` (у debian-slim bash є).
set -euo pipefail

echo "entrypoint: applying schema migrations (migrate:schema)"
node dist/db/migrate.js schema

echo "entrypoint: starting application (${HOST:-0.0.0.0}:${PORT:-3000})"
exec node dist/index.js
