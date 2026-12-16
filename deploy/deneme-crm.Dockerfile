# Deneme CRM'i imajı (tools/dev-crm + tools/deneme-panel). Bağlam: depo kökü. Yalnızca deneme ortamında
# (compose profili "deneme").
FROM node:24-alpine3.23@sha256:5628fc5dfc8988bba1d56977ef27a39c4d42e3f33f6cf59c207e19e1379c8b35 AS panel
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/api/package.json packages/api/
COPY tools/deneme-panel/package.json tools/deneme-panel/
RUN pnpm install --frozen-lockfile --filter @gtts/deneme-panel...
# Panel @gtts/api'den sabitler (değer) alır: paket derlenmeden Vite onu çözemez (yalnızca tip içe aktarımı silinir).
COPY packages/api packages/api
RUN pnpm --filter @gtts/api build
COPY tools/deneme-panel tools/deneme-panel
RUN pnpm --filter @gtts/deneme-panel build

FROM node:24-alpine3.23@sha256:5628fc5dfc8988bba1d56977ef27a39c4d42e3f33f6cf59c207e19e1379c8b35
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/api/package.json packages/api/
COPY tools/dev-crm/package.json tools/dev-crm/
RUN pnpm install --frozen-lockfile --filter @gtts/dev-crm...
COPY tools/dev-crm tools/dev-crm
COPY --from=panel /app/tools/deneme-panel/dist tools/deneme-panel/dist
# The gateway reads constants of @gtts/api at run time (legal.ts).
COPY --from=panel /app/packages/api/dist packages/api/dist
# Cihaz giriş sayfasındaki SyncHUB işareti ve sekme simgesi.
COPY assets/isaret.svg assets/simge.svg assets/
# Adlandırılmış birim ilk oluşturulurken bu sahipliği alır (imza anahtarı, yenileme token'ları).
RUN mkdir /data && chown node:node /data
USER node
WORKDIR /app/tools/dev-crm
EXPOSE 9000
CMD ["node_modules/.bin/tsx", "src/main.ts"]
