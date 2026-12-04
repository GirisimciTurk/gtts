# Deneme CRM'i imajı (tools/dev-crm + tools/deneme-panel). Bağlam: depo kökü. Yalnızca deneme ortamında
# (compose profili "deneme").
FROM node:24-alpine AS panel
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/api/package.json packages/api/
COPY tools/deneme-panel/package.json tools/deneme-panel/
RUN pnpm install --frozen-lockfile --filter @gtts/deneme-panel...
COPY tools/deneme-panel tools/deneme-panel
RUN pnpm --filter @gtts/deneme-panel build

FROM node:24-alpine
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/api/package.json packages/api/
COPY tools/dev-crm/package.json tools/dev-crm/
RUN pnpm install --frozen-lockfile --filter @gtts/dev-crm...
COPY tools/dev-crm tools/dev-crm
COPY --from=panel /app/tools/deneme-panel/dist tools/deneme-panel/dist
# Cihaz giriş sayfasındaki GTTS işareti ve sekme simgesi.
COPY assets/isaret.svg assets/simge.svg assets/
# Adlandırılmış birim ilk oluşturulurken bu sahipliği alır (imza anahtarı, yenileme token'ları).
RUN mkdir /data && chown node:node /data
USER node
WORKDIR /app/tools/dev-crm
EXPOSE 9000
CMD ["node_modules/.bin/tsx", "src/main.ts"]
