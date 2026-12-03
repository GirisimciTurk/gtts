# Zaman Servisi imajı. Bağlam: depo kökü (docker compose: context ..).
FROM node:24-alpine AS build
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

FROM node:24-alpine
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
