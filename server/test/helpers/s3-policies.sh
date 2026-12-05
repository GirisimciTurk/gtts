#!/bin/sh
# Ek deposu hesaplarını test deposunda kurar: nesne kilidi açık `gtts-ekler` kovası, deploy/rustfs/
# altındaki politikalar ve iki hesap (uygulama, imha). README → "Ek deposu hesapları"ndaki adımların
# aynısıdır. İstemci RustFS imajındaki `rc`dir (MinIO istemcisi mc arşivlendi ve dağıtılmıyor); imaj
# sürümü deploy/docker-compose.yml ile aynı tutulur. s3-policies.int.test.ts bu hesaplarla çalışır.
#
#   server/test/helpers/s3-policies.sh http://127.0.0.1:59000 gtts gtts-test-secret
#
# Gece uçtan uca testi (deploy/e2e/uctan-uca.sh) compose ağındaki depoya kendi parolalarıyla kurar:
# S3_NETWORK (varsayılan host), APP_SECRET, IMHA_SECRET.
set -eu
ENDPOINT=$1
ROOT_KEY=$2
ROOT_SECRET=$3
POLICIES=$(cd "$(dirname "$0")/../../../deploy/rustfs" && pwd)

docker run --rm --network "${S3_NETWORK:-host}" -v "$POLICIES:/p:ro" \
  -e ENDPOINT="$ENDPOINT" -e ROOT_KEY="$ROOT_KEY" -e ROOT_SECRET="$ROOT_SECRET" \
  -e APP_SECRET="${APP_SECRET:-gtts-app-test-secret}" -e IMHA_SECRET="${IMHA_SECRET:-gtts-imha-test-secret}" \
  --entrypoint sh rustfs/rustfs:1.0.7 -c '
    set -eu
    rc alias set r "$ENDPOINT" "$ROOT_KEY" "$ROOT_SECRET" >/dev/null
    rc bucket create --with-lock --ignore-existing r/gtts-ekler
    rc admin policy create r gtts-app /p/gtts-app-policy.json
    rc admin policy create r gtts-imha /p/gtts-imha-policy.json
    rc admin user add r gtts-app "$APP_SECRET"
    rc admin policy attach r gtts-app --user gtts-app
    rc admin user add r gtts-imha "$IMHA_SECRET"
    rc admin policy attach r gtts-imha --user gtts-imha
  '
