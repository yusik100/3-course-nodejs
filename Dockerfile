# Образ Task Tracker API (spec-04, §6; ADR-0004).
#
# База запінена на 24.13: вбудований `node:sqlite` вимагає Node >= 24.13 (ADR-0001, `engines`), а плаваючий тег
# `node:24-slim` колись міг би вказати на молодшу версію.
#
# Три стадії: залежності -> збірка -> рантайм без devDependencies. У рантаймі працюємо від непривілейованого `node`,
# а каталог для файлу SQLite (`/app/data`) створюємо й віддаємо цьому користувачу ще на етапі образу.
#
# HEALTHCHECK свідомо немає: трафік перемикає Render за `healthCheckPath: /health` (render.yaml), а в `-slim` немає
# curl/wget для класичного healthcheck-а.

FROM node:24.13-slim AS deps
WORKDIR /app

COPY package.json package-lock.json ./
# Workspace-пакет мусить мати маніфест до `npm ci`: npm читає `workspaces` і лінкує `@task-tracker/tickets`.
COPY packages/tickets/package.json ./packages/tickets/package.json
# `--ignore-scripts`: `prepare` викликає husky, якому в контейнері нічого робити (немає ні git, ні хук-потреби).
RUN npm ci --ignore-scripts

FROM deps AS build
WORKDIR /app

COPY tsconfig.json tsconfig.build.json ./
COPY packages ./packages
COPY src ./src
RUN npm run build

FROM node:24.13-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    DB_DRIVER=sqlite \
    DB_PATH=/app/data/task-tracker.db

COPY package.json package-lock.json ./
COPY packages/tickets/package.json ./packages/tickets/package.json
# Те саме, що в стадії deps, плюс без devDependencies: у рантаймі не потрібні ні tsc, ні tsx, ні husky.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY --from=build /app/packages/tickets/dist ./packages/tickets/dist
COPY scripts/entrypoint.sh ./scripts/entrypoint.sh
# `sed` нормалізує EOL: на Windows-чекауті файл може мати CRLF, і тоді shebang стає `/usr/bin/env: 'bash\r'`
# — контейнер не стартує. `.gitattributes` захищає клони, `sed` — конкретний образ.
RUN sed -i 's/\r$//' ./scripts/entrypoint.sh \
    && chmod +x ./scripts/entrypoint.sh \
    && mkdir -p /app/data \
    && chown -R node:node /app/data

USER node
EXPOSE 3000

ENTRYPOINT ["./scripts/entrypoint.sh"]
