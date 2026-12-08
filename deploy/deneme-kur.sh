#!/bin/sh
# Deneme sunucusuna elle kurulum: deploy/kur.sh'i deneme sunucusunun ayarlarıyla çağırır.
#
#   deploy/deneme-kur.sh                  GitHub'daki main'i kurar (CI'ı başarılı olmalı)
#   deploy/deneme-kur.sh --ci-beklemeden  CI'ı beklemeden kurar
#   deploy/deneme-kur.sh [--ci-beklemeden] COMMIT
#
# Gerekenler: ~/.ssh/id_gtts (sunucuya root anahtarı), GitHub CLI (gh, CI denetimi için).
# Ortam değişkenleriyle (GTTS_SUNUCU, GTTS_ALAN, GTTS_SSH) başka sunucuya yönlendirilebilir.
set -eu
cd "$(dirname "$0")/.."

export GTTS_SUNUCU="${GTTS_SUNUCU:-root@179.67.227.16}"
export GTTS_ALAN="${GTTS_ALAN:-179-67-227-16.sslip.io}"
export GTTS_SSH="${GTTS_SSH:-ssh -i $HOME/.ssh/id_gtts}"

ci=""
if [ "${1:-}" = "--ci-beklemeden" ]; then ci="--ci-beklemeden"; shift; fi
if [ $# -eq 0 ]; then
    git fetch -q origin main
    set -- origin/main
fi
exec sh deploy/kur.sh $ci "$1"
