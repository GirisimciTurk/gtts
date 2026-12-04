# Deneme CRM'i imajı (tools/dev-crm). Bağlam: depo kökü. Yalnızca deneme ortamında (compose profili "deneme").
FROM node:24-alpine
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/api/package.json packages/api/
COPY tools/dev-crm/package.json tools/dev-crm/
RUN pnpm install --frozen-lockfile --filter @gtts/dev-crm...
COPY tools/dev-crm tools/dev-crm
# Adlandırılmış birim ilk oluşturulurken bu sahipliği alır (imza anahtarı, yenileme token'ları).
RUN mkdir /data && chown node:node /data
USER node
WORKDIR /app/tools/dev-crm
EXPOSE 9000
CMD ["node_modules/.bin/tsx", "src/main.ts"]
