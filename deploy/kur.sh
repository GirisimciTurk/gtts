#!/bin/sh
# Zaman Servisini sunucuya kurar; yeni sürüm sağlıklı açılmazsa bir öncekine geri döner.
#
#   deploy/kur.sh [--ci-beklemeden] [COMMIT]          (varsayılan: HEAD)
#     GTTS_SUNUCU   ssh hedefi, ör. root@179.67.227.16
#     GTTS_ALAN     alan adı, ör. 179-67-227-16.sslip.io (sağlık denetimi https://<alan>/api/v1/health)
#     GTTS_SSH      ssh komutu (varsayılan "ssh"), ör. "ssh -i ~/.ssh/id_gtts"
#
# 1. Commit'in CI'ı başarılı olmalı (--ci-beklemeden atlar; GitHub CLI gerekir).
# 2. Kaynak `git archive` ile /opt/gtts'e açılır; .env'e GTTS_SURUM=<commit> yazılır, imajlar bu
#    etiketle derlenir (gtts-server:<commit>) ve servisler yeniden başlar.
# 3. /health yanıtında commit bu commit olana ve durum "ok" olana kadar 3 dakika beklenir.
# 4. Olmazsa günlükler yazılır, önceki commit'in kaynağı ve imajı geri konur (etiketli imaj duruyorsa
#    katmanlar önbellekten gelir), sağlığı denetlenir ve betik hatayla biter. Migration'lar geri alınmaz: her migration
#    bir önceki sürümün koduyla da çalışacak biçimde yazılır (sütun eklenir, aynı sürümde silinmez).
set -eu

ci=1
if [ "${1:-}" = "--ci-beklemeden" ]; then ci=0; shift; fi
sunucu="${GTTS_SUNUCU:?GTTS_SUNUCU verilmeli (ör. root@sunucu)}"
alan="${GTTS_ALAN:?GTTS_ALAN verilmeli (ör. gtts.sirket.com)}"
ssh_cmd="${GTTS_SSH:-ssh} -o BatchMode=yes"
kok=/opt/gtts

tam="$(git rev-parse --verify "${1:-HEAD}^{commit}")"
commit="$(git rev-parse --short=7 "$tam")"

if [ "$ci" = 1 ]; then
    sonuc="$(gh run list --commit "$tam" --workflow CI --limit 1 --json status,conclusion --jq '.[0] | "\(.status) \(.conclusion)"')"
    [ "$sonuc" = "completed success" ] || { echo "CI $commit için başarılı değil: ${sonuc:-çalışma yok} (--ci-beklemeden ile atlanır)" >&2; exit 1; }
fi

uzak() { $ssh_cmd "$sunucu" "$@"; }

# Kaynağı açar, .env'deki GTTS_SURUM'u yazar, derler (imaj yoksa) ve başlatır. Caddyfile tek dosya
# olarak bağlı: tar yeni dosya yazınca konteyner eskisini görmeye devam eder, değiştiyse Caddy yeniden başlar.
# Hata verirse 1 döner (çağıran geri döner; set -e burada kesmez, çünkü kur bir if içinde çağrılır).
kur() {
    c="$1"
    # Kod klasörleri açılmadan önce silinir: üstüne açılırsa başka sürümün eklediği dosyalar kalır (geri dönüşte
    # yeni sürümün dosyaları eski kodla derlenmeye çalışılır). deploy/ kalır: .env, secrets/, depo/ git'te değildir.
    klasorler="$(git ls-tree "$c" | awk '$2 == "tree" && $4 != "deploy" { printf "%s ", $4 }')"
    git archive "$c" | uzak "cd $kok && rm -rf $klasorler && tar -x -C $kok && echo $c > $kok/SURUM" || return 1
    uzak "cd $kok/deploy && { grep -q '^GTTS_SURUM=' .env && sed -i 's/^GTTS_SURUM=.*/GTTS_SURUM=$c/' .env || printf '\nGTTS_SURUM=$c\n' >> .env; } \
        && docker compose build -q && docker compose up -d \
        && { docker compose exec -T caddy cat /etc/caddy/Caddyfile | cmp -s - Caddyfile || docker compose restart caddy; }"
}

# Sağlık: durum ok ve (verildiyse) commit eşleşmeli. 36 × 5 sn.
saglikli() {
    beklenen="$1"
    i=0
    while [ $i -lt 36 ]; do
        yanit="$(curl -fsS --max-time 5 "https://$alan/api/v1/health" 2>/dev/null || true)"
        case "$yanit" in
            *'"durum":"ok"'*)
                if [ -z "$beklenen" ] || printf '%s' "$yanit" | grep -q "\"commit\":\"$beklenen\""; then
                    echo "    sağlıklı: $yanit"
                    return 0
                fi
                ;;
        esac
        i=$((i + 1))
        sleep 5
    done
    echo "    sağlıksız: ${yanit:-yanıt yok}"
    return 1
}

onceki="$(uzak "cat $kok/SURUM 2>/dev/null" || true)"
echo "==> $sunucu: ${onceki:-?} → $commit"
if [ "$onceki" = "$commit" ]; then echo "zaten kurulu"; exit 0; fi

if kur "$commit" && saglikli "$commit"; then
    # Eski etiketli imajlardan son üçü kalır; etiketsiz katmanlar silinir.
    uzak "for r in gtts-server gtts-deneme-crm; do docker image ls \$r --format '{{.CreatedAt}}\t{{.Tag}}' | sort -r | tail -n +4 | cut -f2 \
        | grep -v '^yerel$' | xargs -r -I{} docker image rm \$r:{} >/dev/null 2>&1; done; docker image prune -f >/dev/null" || true
    echo "==> kuruldu: $commit"
    exit 0
fi

echo "==> $commit sağlıklı açılmadı; günlükler:" >&2
uzak "cd $kok/deploy && docker compose ps -a && docker compose logs --tail 40 migrate server" >&2 || true
if [ -z "$onceki" ] || ! git cat-file -e "$onceki^{commit}" 2>/dev/null; then
    echo "==> önceki sürüm bilinmiyor ($onceki); geri dönülemedi" >&2
    exit 1
fi
echo "==> geri dönülüyor: $onceki" >&2
# Önceki sürüm /health'te commit bildirmiyor olabilir: yalnızca durum denetlenir.
if kur "$onceki" && saglikli ""; then
    echo "==> $onceki geri kuruldu; $commit kurulamadı" >&2
else
    echo "==> geri dönüş de sağlıklı açılmadı: sunucuya bakın" >&2
fi
exit 1
