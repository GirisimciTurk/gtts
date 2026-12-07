#!/bin/sh
# Windows ajanının yeni sürümünü paket deposuna koyar: Windows ajanları sunucudan bu sürümü öğrenip
# kendiliğinden kurar (README → Ajan güncellemesi). CI çıktısını (MSI + surum.json) GitHub'dan indirir,
# SHA-256 özetini doğrular, depoya sürüm numaralı adla koyar; surum.json en son yazılır, böylece ajanlar
# dosya tamamlanmadan yeni sürümü görmez. Bir önceki sürümün MSI'ı (indirmesi süren ajanlar için) kalır.
#
#   deploy/depo-yayinla.sh [-r ÇALIŞMA_NO] [--deneme] [--alan ALAN [--crm CRM_ADRESI]] HEDEF
#     HEDEF       depo klasörü: yerel yol ya da kullanici@sunucu:/opt/gtts/deploy/depo
#     -r          CI çalışması (varsayılan: main'de Windows paketi derlenmiş son başarılı çalışma; paket
#                 yalnızca gece ve elle çalışmada derlenir)
#     --deneme    deneme ortamının adresleri gömülü MSI'ı (gtts-agent-msi-deneme-ortami); yoksa şirket
#                 sertifikasıyla imzalı paket (gtts-agent-msi; GTTS_WINDOWS_SIGN_PFX gizi gerekir)
#     --alan      sunucunun alan adı: şirket bilgisayarlarının kurulum betiği windows/kur.ps1 de konur
#                 (agent/packaging/windows/kur.ps1; depo adresi ve gtts-imza.cer doldurulur). Adressiz
#                 pakette --crm (CRM'in issuer adresi) de gerekir; sunucu adresi https://ALAN/api/v1.
#   GTTS_SSH="ssh -i ~/.ssh/anahtar" ile ssh komutu değiştirilir.
set -eu

run=""
artifact="gtts-agent-msi"
alan=""
crm=""
while [ $# -gt 1 ]; do
    case "$1" in
        -r) run="$2"; shift 2 ;;
        --deneme) artifact="gtts-agent-msi-deneme-ortami"; shift ;;
        --alan) alan="$2"; shift 2 ;;
        --crm) crm="$2"; shift 2 ;;
        *) echo "bilinmeyen seçenek: $1" >&2; exit 2 ;;
    esac
done
case "$alan" in
    *[!a-z0-9.-]*) echo "--alan geçersiz: $alan" >&2; exit 2 ;;
esac
case "$crm" in
    "") ;;
    https://*) case "$crm" in *[\|\"\'\ \`\$]*) echo "--crm geçersiz: $crm" >&2; exit 2 ;; esac ;;
    *) echo "--crm https:// ile başlamalı" >&2; exit 2 ;;
esac
if [ -n "$alan" ] && [ "$artifact" = gtts-agent-msi ] && [ -z "$crm" ]; then
    echo "adressiz pakette kurulum betiği için --crm gerekli" >&2
    exit 2
fi
hedef="${1:?HEDEF verilmeli (README → Ajan güncellemesi)}"
ssh_cmd="${GTTS_SSH:-ssh}"

if [ -z "$run" ]; then
    for r in $(gh run list --branch main --workflow CI --status success --limit 40 --json databaseId --jq '.[].databaseId'); do
        if gh api "repos/{owner}/{repo}/actions/runs/$r/artifacts" --jq '.artifacts[] | select(.expired | not) | .name' | grep -qx "$artifact"; then
            run="$r"
            break
        fi
    done
    [ -n "$run" ] || { echo "main'de $artifact çıktısı olan başarılı CI çalışması yok" >&2; exit 1; }
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
echo "==> CI çalışması $run: $artifact indiriliyor"
gh run download "$run" -n "$artifact" -D "$tmp/indir"
[ -f "$tmp/indir/gtts-agent.msi" ] && [ -f "$tmp/indir/surum.json" ] \
    || { echo "çıktıda gtts-agent.msi ya da surum.json yok (eski bir CI çalışması olabilir)" >&2; exit 1; }

surum="$(jq -r '.surum' "$tmp/indir/surum.json")"
sha="$(jq -r '.sha256' "$tmp/indir/surum.json")"
dosya="gtts-agent-$surum.msi"
case "$surum" in
    *[!0-9.]* | "") echo "surum.json geçersiz: $surum" >&2; exit 1 ;;
esac
[ "$(jq -r '.dosya' "$tmp/indir/surum.json")" = "$dosya" ] || { echo "surum.json'da dosya adı beklenmedik" >&2; exit 1; }
echo "$sha  $tmp/indir/gtts-agent.msi" | sha256sum -c --quiet - || { echo "MSI özeti surum.json ile uyuşmuyor" >&2; exit 1; }

mkdir -p "$tmp/windows"
mv "$tmp/indir/gtts-agent.msi" "$tmp/windows/$dosya"
mv "$tmp/indir/surum.json" "$tmp/windows/surum.json"
echo "==> sürüm $surum ($sha)"

# Kurulum betiği: depo adresi, kurulum özellikleri ve şirketin imza sertifikası (base64 DER) doldurulur.
if [ -n "$alan" ]; then
    kok="$(cd "$(dirname "$0")/.." && pwd)"
    ozellikler=""
    [ "$artifact" = gtts-agent-msi ] && ozellikler="SERVER_URL=https://$alan/api/v1 CRM_ISSUER=$crm"
    sed -e "s|__DEPO__|https://$alan/depo/windows|" -e "s|__OZELLIKLER__|$ozellikler|" \
        -e "s|__SERTIFIKA__|$(base64 -w0 "$kok/agent/packaging/windows/gtts-imza.cer")|" \
        "$kok/agent/packaging/windows/kur.ps1" > "$tmp/windows/kur.ps1"
    ! grep -q '__[A-Z]*__' "$tmp/windows/kur.ps1" || { echo "kur.ps1 doldurulamadı" >&2; exit 1; }
    echo "==> kurulum betiği: irm https://$alan/depo/windows/kur.ps1 | iex"
fi

# Sunucuda: önce MSI, sonra ilk kurulum için sabit adlı kopya, en son surum.json (rsync geçici dosyaya
# yazıp yerine taşır). Sonra sürüm numaralı eski MSI'lardan son ikisi dışındakiler silinir.
case "$hedef" in
    *:*)
        sunucu="${hedef%%:*}"
        yol="${hedef#*:}"
        $ssh_cmd "$sunucu" "mkdir -p '$yol/windows'"
        rsync -e "$ssh_cmd" -t "$tmp/windows/$dosya" "$hedef/windows/$dosya"
        rsync -e "$ssh_cmd" -t "$tmp/windows/$dosya" "$hedef/windows/gtts-agent.msi"
        [ -z "$alan" ] || rsync -e "$ssh_cmd" -t "$tmp/windows/kur.ps1" "$hedef/windows/kur.ps1"
        rsync -e "$ssh_cmd" -t "$tmp/windows/surum.json" "$hedef/windows/surum.json"
        $ssh_cmd "$sunucu" "cd '$yol/windows' && ls gtts-agent-[0-9]*.msi | sort -V | head -n -2 | xargs -r rm -f && ls -l"
        ;;
    *)
        mkdir -p "$hedef/windows"
        cp "$tmp/windows/$dosya" "$hedef/windows/$dosya.yeni" && mv "$hedef/windows/$dosya.yeni" "$hedef/windows/$dosya"
        cp "$tmp/windows/$dosya" "$hedef/windows/gtts-agent.msi.yeni" && mv "$hedef/windows/gtts-agent.msi.yeni" "$hedef/windows/gtts-agent.msi"
        [ -z "$alan" ] || { cp "$tmp/windows/kur.ps1" "$hedef/windows/kur.ps1.yeni" && mv "$hedef/windows/kur.ps1.yeni" "$hedef/windows/kur.ps1"; }
        cp "$tmp/windows/surum.json" "$hedef/windows/surum.json.yeni" && mv "$hedef/windows/surum.json.yeni" "$hedef/windows/surum.json"
        (cd "$hedef/windows" && ls gtts-agent-[0-9]*.msi | sort -V | head -n -2 | xargs -r rm -f && ls -l)
        ;;
esac
echo "==> yayınlandı: Windows ajanları günde 3 kez (8 saatte bir) denetler ve $surum sürümünü kişi bilgisayarın başında değilken (ekran kilitli ya da boşta), en geç iki gün içinde kurar"
