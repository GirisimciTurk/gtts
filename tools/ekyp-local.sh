#!/usr/bin/env bash
# Run both processes in the foreground. Keep configuration out of the repository.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
state=${EKYP_SYNCHUB_DIR:-"$HOME/.local/share/ekyp/synchub"}
[[ $state == /* ]] || { echo "EKYP_SYNCHUB_DIR mutlak yol olmalı." >&2; exit 1; }
: "${DATABASE_URL:?Yerel SyncHUB PostgreSQL adresini ayarlayın}"
for file in org.json ekyp-client-secret; do
  [[ -s "$state/$file" ]] || { echo "Eksik dosya $state/$file" >&2; exit 1; }
done
db=$DATABASE_URL
unset DATABASE_URL
pnpm --filter @gtts/api build
pnpm --filter @gtts/deneme-panel build
DATABASE_URL="$db" HOST=127.0.0.1 PORT=8790 CRM_JWKS_URL=http://localhost:9100/jwks \
  CRM_ISSUER=http://localhost:9100 ATTACHMENT_STORE=fs ATTACHMENT_DIR="$state/ekler" ATTACHMENT_SCAN=yok \
  setsid pnpm --filter @gtts/server exec tsx src/index.ts &
server=$!
cleanup() {
  kill -- "-$server" 2>/dev/null || true
  if [[ -n ${gateway:-} ]]; then kill -- "-$gateway" 2>/dev/null || true; fi
  wait || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM
for _ in {1..60}; do
  kill -0 "$server"
  if curl -fsS http://127.0.0.1:8790/api/v1/health >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS http://127.0.0.1:8790/api/v1/health >/dev/null
kill -0 "$server"
DEV_DIR="$state/dev-crm" DEV_CRM_PORT=9100 DEV_CRM_HOST=127.0.0.1 DEV_CRM_ISSUER=http://localhost:9100 \
  DEV_CRM_PROXY=0 DEV_CRM_DEV_TOKEN=0 DEV_CRM_API_URL=http://127.0.0.1:8790/api/v1 \
  DEV_CRM_DATA_FILE="$state/org.json" EKYP_SSO_ISSUER=http://localhost:8080/oidc \
  EKYP_SSO_CLIENT_ID=synchub EKYP_SSO_CLIENT_SECRET_FILE="$state/ekyp-client-secret" \
  EKYP_SSO_WEB_ORIGIN=http://localhost:5173 setsid pnpm --filter @gtts/dev-crm start &
gateway=$!
wait -n "$server" "$gateway"
