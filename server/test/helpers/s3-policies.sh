#!/bin/sh
# Ek deposu hesaplarını test deposunda kurar: nesne kilidi açık `gtts-ekler` kovası, deploy/rustfs/
# altındaki politikalar ve iki hesap (uygulama, imha). README → "Ek deposu hesapları"ndaki adımların
# aynısıdır; mc istemcisi kapsayıcıda çalışır (RELEASE.2025-08-13T08-35-41Z, özetle sabit). s3-policies.int.test.ts bu hesaplarla çalışır.
#
#   server/test/helpers/s3-policies.sh http://127.0.0.1:59000 gtts gtts-test-secret
set -eu
ENDPOINT=$1
ROOT_KEY=$2
ROOT_SECRET=$3
POLICIES=$(cd "$(dirname "$0")/../../../deploy/rustfs" && pwd)

docker run --rm --network host -v "$POLICIES:/p:ro" \
  -e ENDPOINT="$ENDPOINT" -e ROOT_KEY="$ROOT_KEY" -e ROOT_SECRET="$ROOT_SECRET" \
  --entrypoint sh minio/mc@sha256:a7fe349ef4bd8521fb8497f55c6042871b2ae640607cf99d9bede5e9bdf11727 -c '
    set -eu
    mc alias set r "$ENDPOINT" "$ROOT_KEY" "$ROOT_SECRET" >/dev/null
    mc ls r/gtts-ekler >/dev/null 2>&1 || mc mb --with-lock r/gtts-ekler
    mc admin policy create r gtts-app /p/gtts-app-policy.json
    mc admin policy create r gtts-imha /p/gtts-imha-policy.json
    mc admin user add r gtts-app gtts-app-test-secret
    mc admin policy attach r gtts-app --user gtts-app || true
    mc admin user add r gtts-imha gtts-imha-test-secret
    mc admin policy attach r gtts-imha --user gtts-imha || true
  '
