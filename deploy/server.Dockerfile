# Zaman Servisi imajı. Bağlam: depo kökü (docker compose: context ..).
# Alpine sürümü sabit: yedek için pg_dump veritabanıyla aynı ana sürümde (16) olmalı (17'nin dökümü 16'ya
# geri yüklenmez). node:24-alpine Alpine 3.25'e geçince postgresql16-client kalmadı (5 Aralık 2026);
# 3.23 onu taşıyan son sürüm. Veritabanı yükseltilince bu satırlar ve postgresql16-client birlikte değişir.
FROM node:24-alpine3.23@sha256:5628fc5dfc8988bba1d56977ef27a39c4d42e3f33f6cf59c207e19e1379c8b35 AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/api/package.json packages/api/
COPY server/package.json server/
RUN pnpm install --frozen-lockfile
COPY packages/api packages/api
COPY server server
RUN pnpm --filter @gtts/api build && pnpm --filter @gtts/server build \
 && pnpm --filter @gtts/server deploy --prod --legacy /out

FROM node:24-alpine3.23@sha256:5628fc5dfc8988bba1d56977ef27a39c4d42e3f33f6cf59c207e19e1379c8b35
WORKDIR /app
ENV NODE_ENV=production
# pg_dump: günlük yedek servisi (veritabanıyla aynı ana sürüm).
RUN apk add --no-cache postgresql16-client
COPY --from=build /out/node_modules server/node_modules
COPY --from=build /out/package.json server/package.json
COPY --from=build /app/server/dist server/dist
COPY --from=build /app/server/migrations server/migrations
COPY --from=build /app/server/assets server/assets
USER node
EXPOSE 8080
CMD ["node", "server/dist/index.js"]
