#!/bin/sh
# Ek deposu hesaplarını test deposunda kurar: nesne kilidi açık `gtts-ekler` kovası, deploy/rustfs/
# altındaki politikalar ve iki hesap (uygulama, imha). README → "Ek deposu hesapları"ndaki adımların
# aynısıdır. İstemci RustFS imajındaki `rc`dir (MinIO istemcisi mc arşivlendi ve dağıtılmıyor); imaj
# sürümü deploy/docker-compose.yml ile aynı tutulur. s3-policies.int.test.ts bu hesaplarla çalışır.
#
#   server/test/helpers/s3-policies.sh http://127.0.0.1:59000 gtts gtts-test-secret
set -eu
ENDPOINT=$1
ROOT_KEY=$2
ROOT_SECRET=$3
POLICIES=$(cd "$(dirname "$0")/../../../deploy/rustfs" && pwd)

docker run --rm --network host -v "$POLICIES:/p:ro" \
  -e ENDPOINT="$ENDPOINT" -e ROOT_KEY="$ROOT_KEY" -e ROOT_SECRET="$ROOT_SECRET" \
  --entrypoint sh rustfs/rustfs:1.0.7 -c '
    set -eu
    rc alias set r "$ENDPOINT" "$ROOT_KEY" "$ROOT_SECRET" >/dev/null
    rc bucket create --with-lock --ignore-existing r/gtts-ekler
    rc admin policy create r gtts-app /p/gtts-app-policy.json
    rc admin policy create r gtts-imha /p/gtts-imha-policy.json
    rc admin user add r gtts-app gtts-app-test-secret
    rc admin policy attach r gtts-app --user gtts-app
    rc admin user add r gtts-imha gtts-imha-test-secret
    rc admin policy attach r gtts-imha --user gtts-imha
  '
