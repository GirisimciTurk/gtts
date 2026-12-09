#!/bin/sh
# Gece uçtan uca testi: kurulumun bütün parçaları birlikte çalışıyor mu (.github/workflows/gece.yml).
#
#   GTTS_AGENT_BIN=agent/target/release/gtts-agent deploy/e2e/uctan-uca.sh [COMMIT]   (varsayılan: HEAD)
#     E2E_DIR    çalışma klasörü (varsayılan: geçici); E2E_KEEP=1 ise yığın sonda kaldırılmaz
#
# Gerekenler: docker (compose), age ve age-keygen, curl, jq, python3, openssl; 80 ve 443 portları boş olmalı.
#
# 1. Commit `git archive` ile çalışma klasörüne açılır (kur.sh gibi); .env ve gizliler rastgele üretilir,
#    alan adı localhost (Caddy kendi yerel CA'sıyla sertifika verir), deneme CRM'i açık.
# 2. Ek deposunun uygulama ve imha hesapları kurulur (server/test/helpers/s3-policies.sh), bütün
#    servisler deploy/docker-compose.yml ile derlenip başlar; /health'te commit görünene kadar beklenir.
# 3. Gerçek ajan, deneme CRM'inde cihaz girişiyle (kod betikle onaylanır) mTLS sertifikası alır ve
#    çalışır. Tepsinin yerine yerel kanaldan (deploy/e2e/tepsi.py): hesap bilgisi, tanılamalı sorun
#    bildirimi ve bir PDF eki (RustFS + ClamAV).
# 4. Panelden sistem yöneticisi olarak: cihaz listesinde ajan sürümü, sorun bildirimi ve tanılaması,
#    panelden bildirim, sistem sağlığı ve hazırlık listesi, "Verilerimi indir". Kişiye özel şifre:
#    ilk şifreyle işe alma, kişinin kendi şifresini belirlemesi, yöneticinin geçici şifre vermesi.
# 5. Yedek servisi bir kez çalıştırılır: şifreli döküm ofisin anahtarıyla açılmalı, ek aynada olmalı.
# Bir adım tutmazsa günlükler yazılır ve betik hatayla biter.
set -eu

kok="$(git rev-parse --show-toplevel)"
ajan="$(realpath "${GTTS_AGENT_BIN:-$kok/agent/target/release/gtts-agent}")"
[ -x "$ajan" ] || { echo "ajan ikilisi yok: $ajan (cargo build --release -p gtts-agent)" >&2; exit 1; }
for arac in docker age age-keygen curl jq python3 openssl; do
    command -v "$arac" >/dev/null || { echo "$arac gerekli" >&2; exit 1; }
done

tam="$(git -C "$kok" rev-parse --verify "${1:-HEAD}^{commit}")"
commit="$(git -C "$kok" rev-parse --short=7 "$tam")"
is="${E2E_DIR:-$(mktemp -d)}"
mkdir -p "$is"
is="$(realpath "$is")"
dc() { docker compose -p gtts-e2e --project-directory "$is/deploy" -f "$is/deploy/docker-compose.yml" "$@"; }
adim() { printf '\n==> %s\n' "$*"; }
hata() {
    echo "HATA: $*" >&2
    exit 1
}

ajan_pid=""
ajan2_pid=""
bitir() {
    kod=$?
    [ -n "$ajan_pid" ] && kill "$ajan_pid" 2>/dev/null || true
    [ -n "$ajan2_pid" ] && kill "$ajan2_pid" 2>/dev/null || true
    if [ "$kod" -ne 0 ]; then
        echo "==> başarısız; günlükler:" >&2
        dc ps -a >&2 || true
        dc logs --tail 60 migrate bucket-init server deneme-crm caddy >&2 || true
        for g in kayit ajan kayit2 ajan2 kayit3; do [ -f "$is/$g.log" ] && { echo "--- $g.log" >&2; tail -n 60 "$is/$g.log" >&2; }; done
    fi
    if [ "${E2E_KEEP:-0}" != 1 ]; then
        dc down -v --remove-orphans >/dev/null 2>&1 || true
        # Yedek klasörüne konteyner (uid 1000) yazdı; silmek için konteynerden.
        docker run --rm --user 0 --entrypoint rm -v "$is:/is" "gtts-server:$commit" -rf /is/yedek >/dev/null 2>&1 || true
        [ -z "${E2E_DIR:-}" ] && rm -rf "$is"
    fi
    exit "$kod"
}
trap bitir EXIT INT TERM

adim "kaynak: $commit → $is"
git -C "$kok" archive "$tam" | tar -x -C "$is"
cd "$is/deploy"

adim "ortam ve gizliler"
rastgele() { openssl rand -hex 24; }
age-keygen -o "$is/yedek-anahtari.txt" 2>/dev/null
yedek_alici="$(age-keygen -y "$is/yedek-anahtari.txt")"
rustfs_anahtar="gtts-kok"
rustfs_gizli="$(rastgele)"
mkdir -p secrets depo caddy-ek "$is/yedek"
chmod 777 secrets "$is/yedek" # imajdaki node kullanıcısı (uid 1000) yazar
cat > .env <<EOF
POSTGRES_OWNER_PASSWORD=$(rastgele)
GTTS_APP_PASSWORD=$(rastgele)
GTTS_IMHA_PASSWORD=$(rastgele)
RUSTFS_ACCESS_KEY=$rustfs_anahtar
RUSTFS_SECRET_KEY=$rustfs_gizli
GTTS_DOMAIN=localhost
COMPOSE_PROFILES=deneme
CRM_ISSUER=https://localhost/deneme-crm
CRM_JWKS_URL=http://deneme-crm:9000/jwks
BACKUP_AGE_RECIPIENTS=$yedek_alici
BACKUP_HOST_DIR=$is/yedek
GTTS_SURUM=$commit
EOF
printf %s "$rustfs_anahtar" > secrets/s3-root-access-key
printf %s "$rustfs_gizli" > secrets/s3-root-secret-key
printf %s gtts-app > secrets/s3-access-key
uygulama_gizli="$(rastgele)"
printf %s "$uygulama_gizli" > secrets/s3-secret-key
openssl rand -base64 32 > secrets/ozel-ek-anahtari
cp deneme/deneme-crm.example.json secrets/deneme-crm.json
sifre="$(openssl rand -hex 12)"
printf %s "$sifre" > secrets/deneme-crm-sifre
cp deneme/deneme-crm.caddy caddy-ek/
eposta="$(jq -r '.personel[] | select(.roller // [] | index("SISTEM_YONETICISI")) | .eposta' secrets/deneme-crm.json | head -n 1)"
[ -n "$eposta" ] || hata "deneme verisinde sistem yöneticisi yok"
sifresiz_eposta="$(jq -r --arg e "$eposta" '[.personel[] | select(.eposta != $e and (.aktif // true))][0].eposta' secrets/deneme-crm.json)"
# Ortak deneme şifresi (secrets/deneme-crm-sifre) geçiş kipi kapalıyken kimseyi sokmaz; yöneticiye operatör
# komutuyla kişiye özel şifre verilir (README → Deneme ortamı).
yonetici_sifre="Yonetici-$(openssl rand -hex 6)"

adim "imajlar"
dc build -q
dc run --rm --no-deps -v "$is/deploy/secrets:/out" migrate node server/dist/tools/device-ca.js /out >/dev/null

adim "ek deposu hesapları"
dc up -d rustfs
i=0
until docker run --rm --network gtts-e2e_default --entrypoint sh rustfs/rustfs:1.0.7 \
    -c "rc alias set r http://rustfs:9000 $rustfs_anahtar $rustfs_gizli" >/dev/null 2>&1; do
    i=$((i + 1)); [ $i -lt 30 ] || hata "RustFS açılmadı"; sleep 2
done
S3_NETWORK=gtts-e2e_default APP_SECRET="$uygulama_gizli" IMHA_SECRET="$(rastgele)" \
    "$is/server/test/helpers/s3-policies.sh" http://rustfs:9000 "$rustfs_anahtar" "$rustfs_gizli" >/dev/null

adim "servisler"
dc up -d
i=0
until dc exec -T caddy test -f /data/caddy/pki/authorities/local/root.crt 2>/dev/null; do
    i=$((i + 1)); [ $i -lt 60 ] || hata "Caddy yerel CA'sı oluşmadı"; sleep 2
done
dc exec -T caddy cat /data/caddy/pki/authorities/local/root.crt > "$is/caddy-kok.pem"
ca="--cacert $is/caddy-kok.pem"
i=0
until curl -fsS $ca https://localhost/api/v1/health 2>/dev/null | jq -e --arg c "$commit" '.durum == "ok" and .commit == $c' >/dev/null; do
    i=$((i + 1)); [ $i -lt 90 ] || hata "/health $commit için ok olmadı"; sleep 2
done
echo "    sağlık: $(curl -fsS $ca https://localhost/api/v1/health)"

adim "panel girişi ($eposta)"
# giris <e-posta> <şifre> <çerez dosyası> → HTTP durum kodu
giris() {
    curl -sS -o /dev/null -w '%{http_code}' $ca -c "$3" -H 'x-gtts-panel: 1' -H 'content-type: application/json' \
        -d "$(jq -n --arg e "$1" --arg p "$2" '{email: $e, password: $p}')" https://localhost/deneme-crm/panel/giris
}
i=0
until printf '%s\n' "$yonetici_sifre" | dc exec -T deneme-crm node_modules/.bin/tsx src/sifre.ts "$eposta" >/dev/null 2>&1; do
    # Deneme CRM'i personeli ilk açılışta Zaman Servisine aktarır; komut kişiyi oradan bulur.
    i=$((i + 1)); [ $i -lt 30 ] || hata "yöneticiye operatör komutuyla şifre verilemedi"; sleep 2
done
cerez="$is/cerez"
i=0
until [ "$(giris "$eposta" "$yonetici_sifre" "$cerez")" = 200 ]; do
    i=$((i + 1)); [ $i -lt 30 ] || hata "panel girişi olmadı"; sleep 2
done
[ "$(giris "$eposta" "$sifre" "$is/cop")" = 401 ] || hata "ortak deneme şifresi geçiş kipi kapalıyken geçti"
[ "$(giris "$sifresiz_eposta" "$sifre" "$is/cop")" = 401 ] || hata "kişiye özel şifresi olmayan ortak şifreyle girebildi"
panel() { curl -fsS $ca -b "$cerez" "https://localhost/deneme-crm/panel/api/$1"; }
panel_yaz() { curl -fsS $ca -b "$cerez" -H 'x-gtts-panel: 1' -H 'content-type: application/json' -X "$1" -d "$3" "https://localhost/deneme-crm/panel/api/$2"; }
i=0
until panel manage/me >/dev/null 2>&1; do
    i=$((i + 1)); [ $i -lt 30 ] || hata "personel aktarımı bitmedi"; sleep 2
done

adim "ajan kaydı (cihaz girişi)"
# cihaz_onayla <kod> <e-posta> <şifre> [onay sayfasının yazılacağı dosya]: kod ve şifre, sonra Onayla.
cihaz_onayla() {
    jar="$is/cihaz-cerez"; rm -f "$jar"
    sayfa="${4:-$is/onay-sayfasi.html}"
    csrf="$(curl -fsS $ca -c "$jar" "https://localhost/deneme-crm/device?user_code=$1" | sed -n 's/.*name="csrf" value="\([^"]*\)".*/\1/p' | head -n 1)"
    [ -n "$csrf" ] || return 1
    curl -fsS $ca -b "$jar" --data-urlencode adim=giris --data-urlencode "csrf=$csrf" --data-urlencode "user_code=$1" \
        --data-urlencode "email=$2" --data-urlencode "password=$3" https://localhost/deneme-crm/device > "$sayfa" || return 1
    onay="$(sed -n 's/.*name="onay" value="\([^"]*\)".*/\1/p' "$sayfa" | head -n 1)"
    [ -n "$onay" ] || return 1
    curl -fsS $ca -b "$jar" --data-urlencode adim=karar --data-urlencode "csrf=$csrf" --data-urlencode "onay=$onay" \
        --data-urlencode karar=onayla https://localhost/deneme-crm/device | grep -q 'Cihaz onaylandı'
}
export GTTS_SERVER_URL=https://localhost/api/v1 GTTS_CRM_ISSUER=https://localhost/deneme-crm \
    GTTS_STATE_DIR="$is/ajan" GTTS_SERVER_CA_FILE="$is/caddy-kok.pem" GTTS_SOCKET="$is/ajan.sock" \
    GTTS_FLUSH_SECS=5 RUST_LOG=info
"$ajan" register --sahiplik SIRKET > "$is/kayit.log" 2>&1 &
kayit_pid=$!
kod=""
i=0
while [ -z "$kod" ]; do
    i=$((i + 1)); [ $i -lt 60 ] || hata "ajan cihaz kodu yazmadı"; sleep 1
    kod="$(sed -n 's/^Kod: \([A-Z0-9-]*\).*/\1/p' "$is/kayit.log")"
done
cihaz_onayla "$kod" "$eposta" "$yonetici_sifre" "$is/onay-sayfasi.html" || hata "cihaz kodu onaylanmadı"
# Onay sayfası kodu isteyen bilgisayarın adını gösterir (ajan cihaz akışında bildirir).
grep -qF "<strong>$(hostname)</strong>" "$is/onay-sayfasi.html" || hata "onay sayfasında bilgisayarın adı yok"
wait "$kayit_pid" || hata "ajan kaydı başarısız"
echo "    kayıtlı; onay sayfasında bilgisayarın adı göründü"

adim "ajan ve tepsi kanalı"
"$ajan" > "$is/ajan.log" 2>&1 &
ajan_pid=$!
i=0
until [ -S "$is/ajan.sock" ]; do
    i=$((i + 1)); [ $i -lt 30 ] || hata "ajan kanalı açılmadı"; sleep 1
done
# ClamAV imza veritabanını ilk açılışta indirir (birkaç dakika); ek yüklemesi taramayı bekler.
i=0
until [ "$(docker inspect -f '{{.State.Health.Status}}' "$(dc ps -q clamav)")" = healthy ]; do
    i=$((i + 1)); [ $i -lt 120 ] || hata "ClamAV hazır olmadı"; sleep 5
done
tepsi() { python3 "$is/deploy/e2e/tepsi.py" "$is/ajan.sock" "$@"; }
surum="$(sed -n 's/^version = "\(.*\)"/\1/p' "$is/agent/Cargo.toml" | head -n 1)"

tepsi api GET /agent/account | jq -e '.durum == 200' >/dev/null || hata "hesap bilgisi alınamadı"
tepsi api POST /agent/feedback '{"aciklama":"Gece testi: masaüstünden bildirim","tanilama_ekle":true,"tanilama":{"ekran":"1920x1080"}}' \
    | jq -e '.durum == 201' >/dev/null || hata "masaüstünden sorun bildirilemedi"
printf '%%PDF-1.7\n%% SyncHUB gece testi\n' > "$is/ek.pdf"
tepsi ek 'kayit_turu=GUNLUK_RAPOR&tarih=bugun' gece-testi.pdf "$is/ek.pdf" \
    | jq -e '.durum == 201' >/dev/null || hata "ek yüklenemedi (RustFS ya da ClamAV)"
# Bu bilgisayar kimin: masaüstünden kişisel seçilir, ajan ayarlarını hemen yeniler; sonra şirkete döner.
tepsi api PUT /agent/device/ownership '{"sahiplik":"KISISEL"}' | jq -e '.durum == 200 and .govde.degisti' >/dev/null \
    || hata "sahiplik masaüstünden değiştirilemedi"
tepsi durum | jq -e '.sahiplik == "KISISEL" and (.mesaide | type == "boolean")' >/dev/null || hata "ajan yeni sahipliği almadı"
tepsi api PUT /agent/device/ownership '{"sahiplik":"SIRKET"}' | jq -e '.durum == 200' >/dev/null || hata "sahiplik geri alınamadı"
tepsi durum | jq -e '.sahiplik == "SIRKET" and .toplaniyor' >/dev/null || hata "şirket bilgisayarında kayıt sürmüyor"
# Hata kaydı: pencerenin hatası ajana verilir; ajan dakikada bir sunucuya gönderir (panel adımında bakılır).
simdi="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
tepsi api POST /agent/errors "{\"hatalar\":[{\"kaynak\":\"PENCERE\",\"duzey\":\"HATA\",\"bilesen\":\"plan\",\"mesaj\":\"Gece testi: pencere hatası\",\"zaman\":\"$simdi\",\"adet\":1,\"ayrinti\":{\"yigin\":\"plan.html:1\"}}]}" \
    | jq -e '.durum == 200 and .govde.kabul == 1' >/dev/null || hata "pencere hatası ajana verilemedi"
echo "    hesap, sorun bildirimi, ek, sahiplik, hata kaydı: tamam"

adim "panel"
panel admin/devices | jq -e --arg s "$surum" '[.cihazlar[] | select(.ajan_surumu == $s and .durum == "ETKIN")] | length == 1' >/dev/null \
    || hata "cihaz listesinde ajan sürümü $surum yok"
panel admin/feedback | jq -e --arg s "$surum" '[.bildirimler[] | select(.kaynak == "MASAUSTU" and .tanilama.surum == $s
    and .tanilama.ekran == "1920x1080" and (.tanilama.isletim_sistemi | length > 0) and .cihaz.ajan_surumu == $s)] | length == 1' >/dev/null \
    || hata "masaüstü bildirimi ya da tanılaması eksik"
panel_yaz POST me/feedback '{"aciklama":"Gece testi: panelden bildirim","tanilama":{"sayfa":"Bugünüm"}}' >/dev/null
panel admin/health | jq -e '[.hazirlik[] | select(.kod == "VIRUS_TARAMASI" or .kod == "YEDEK") | .durum] | length == 2 and all(. == "TAMAM")' >/dev/null \
    || hata "hazırlık listesinde virüs taraması ya da yedek tamam değil"
panel me/export | jq -e '(.bolumler[] | select(.ad == "sorun_bildirimleri") | .satirlar | length) == 2
    and (.bolumler[] | select(.ad == "cihazlar") | .satirlar | length) == 1
    and (.bolumler[] | select(.ad == "ekler") | .satirlar | length) == 1' >/dev/null \
    || hata "Verilerimi indir eksik"
panel_yaz POST me/errors "{\"hatalar\":[{\"duzey\":\"HATA\",\"bilesen\":\"bugun\",\"mesaj\":\"Gece testi: panel hatası\",\"zaman\":\"$simdi\"}]}" \
    | jq -e '.kabul == 1' >/dev/null || hata "panel hatası kaydedilemedi"
# Ajan biriken hataları dakikada bir gönderir.
i=0
until panel 'admin/errors?gun=1' | jq -e --arg s "$surum" '[.gruplar[] | select(.kaynak == "PENCERE" and .mesaj == "Gece testi: pencere hatası"
        and .cihaz_sayisi == 1 and (.surumler | index($s)))] | length == 1' >/dev/null; do
    i=$((i + 1)); [ $i -lt 30 ] || hata "masaüstü hatası Sistem → Hatalar'da görünmedi"; sleep 5
done
panel 'admin/errors?gun=1&kaynak=PANEL' | jq -e '[.gruplar[] | select(.mesaj == "Gece testi: panel hatası")] | length == 1' >/dev/null \
    || hata "panel hatası Sistem → Hatalar'da yok"
panel admin/health | jq -e '.hatalar.acik_grup >= 2' >/dev/null || hata "sağlıkta hata sayısı yok"
echo "    cihazlar, sorun bildirimleri, sağlık, verilerim, hatalar: tamam"

adim "günlük işlerim"
# Sabah planına madde madde iş girilir; masaüstünde tiklenen iş panelde de yapıldı görünür, panelden geri alınır.
is_id="$(python3 -c 'import uuid; print(uuid.uuid4())')"
tepsi api POST /agent/tasks "$(jq -n --arg i "$is_id" '{id: $i, baslik: "Gece testi: teklifi gönder"}')" \
    | jq -e '.durum == 200 or .durum == 201' >/dev/null || hata "iş eklenemedi"
tepsi api PUT /agent/day/bugun/plan "$(jq -n --arg i "$is_id" '{gorevler: [$i]}')" | jq -e '.durum == 200' >/dev/null \
    || hata "sabah planı kaydedilemedi"
tepsi api PUT "/agent/day/bugun/work/$is_id" '{"tamamlandi":true}' \
    | jq -e --arg i "$is_id" '.durum == 200 and (.govde.isler | map(select(.task_id == $i and .tamamlandi)) | length == 1)' >/dev/null \
    || hata "masaüstünden iş işaretlenemedi"
panel me/day/bugun/work | jq -e --arg i "$is_id" '.plan_girildi and (.isler | map(select(.task_id == $i and .tamamlandi)) | length == 1)' >/dev/null \
    || hata "panelde iş yapıldı görünmüyor"
panel_yaz PUT "me/day/bugun/work/$is_id" '{"tamamlandi":false}' \
    | jq -e --arg i "$is_id" '.isler | map(select(.task_id == $i and (.tamamlandi | not))) | length == 1' >/dev/null \
    || hata "panelden işaret geri alınamadı"
echo "    plan, masaüstünden tik, panelde görme ve geri alma: tamam"

adim "kişiye özel şifre"
ben() { curl -fsS $ca -b "$1" https://localhost/deneme-crm/panel/ben; }
sifre_yaz() { curl -sS -o /dev/null -w '%{http_code}' $ca -b "$1" -H 'x-gtts-panel: 1' -H 'content-type: application/json' -d "$3" "https://localhost/deneme-crm/panel/$2"; }
yeni_eposta="gece-$commit@deneme.test"
ilk="Ilk-$(openssl rand -hex 6)"
birim="$(panel manage/units | jq -r '[.birimler[] | select(.tur != "SIRKET")][0].id')"
kisi="$(panel_yaz POST manage/employees "$(jq -n --arg e "$yeni_eposta" --arg b "$birim" --arg s "$ilk" \
    '{ad_soyad: "Gece Testi", eposta: $e, birim_id: $b, sifre: $s}')")" || hata "işe alınamadı"
kisi_id="$(printf %s "$kisi" | jq -r .id)"
kc="$is/cerez-kisi"
i=0
until [ "$(giris "$yeni_eposta" "$ilk" "$kc")" = 200 ]; do
    # Deneme CRM'i kişi listesini SyncHUB'dan alır (bilinmeyen e-postada 5 sn sonra yeniden).
    i=$((i + 1)); [ $i -lt 10 ] || hata "işe alınan kişi ilk şifresiyle giremedi"; sleep 2
done
ben "$kc" | jq -e '.sifre_gecici == true' >/dev/null || hata "ilk şifre geçici sayılmadı"
[ "$(giris "$yeni_eposta" "$sifre" "$is/cop")" = 401 ] || hata "kişiye özel şifresi olan ortak şifreyle girebildi"
kendi="Kendi-$(openssl rand -hex 6)"
[ "$(sifre_yaz "$kc" sifre "$(jq -n --arg m "yanlis-sifre" --arg y "$kendi" '{mevcut: $m, yeni: $y}')")" = 403 ] \
    || hata "yanlış mevcut şifreyle şifre değişti"
[ "$(sifre_yaz "$kc" sifre "$(jq -n --arg m "$ilk" --arg y "$kendi" '{mevcut: $m, yeni: $y}')")" = 200 ] || hata "kişi şifresini değiştiremedi"
ben "$kc" | jq -e '.sifre_gecici == false' >/dev/null || hata "kendi şifresi geçici sayıldı"
[ "$(giris "$yeni_eposta" "$ilk" "$is/cop")" = 401 ] || hata "eski şifre hâlâ geçiyor"
[ "$(giris "$yeni_eposta" "$kendi" "$kc")" = 200 ] || hata "yeni şifreyle girilemedi"
gecici="Gecici-$(openssl rand -hex 6)"
[ "$(sifre_yaz "$cerez" personel-sifre "$(jq -n --arg k "$kisi_id" --arg s "$gecici" '{employee_id: $k, sifre: $s}')")" = 200 ] \
    || hata "yönetici geçici şifre veremedi"
ben_id="$(panel manage/me | jq -r .employee_id)"
[ "$(sifre_yaz "$cerez" personel-sifre "$(jq -n --arg k "$ben_id" --arg s "$gecici" '{employee_id: $k, sifre: $s}')")" = 403 ] \
    || hata "yönetici kendine panelden şifre verebildi"
curl -fsS $ca -b "$kc" -o /dev/null https://localhost/deneme-crm/panel/ben 2>/dev/null && hata "şifre verilince kişinin oturumu kapanmadı"
[ "$(giris "$yeni_eposta" "$gecici" "$kc")" = 200 ] || hata "geçici şifreyle girilemedi"
ben "$kc" | jq -e '.sifre_gecici == true' >/dev/null || hata "yöneticinin verdiği şifre geçici sayılmadı"
echo "    ilk şifre, kendi şifresi, geçici şifre, oturum kapanması: tamam"

adim "işten çıkarılanın bilgisayarı"
# Ayrılan çalışanın bilgisayarı kilitlenmez: ajan eski kimliği siler, bilgisayarı devralan (ya da SyncHUB'ı
# yeniden kuran) kendi hesabıyla kaydeder.
ajan2() { GTTS_STATE_DIR="$is/ajan2" GTTS_SOCKET="$is/ajan2.sock" "$ajan" "$@"; }
cihaz_kaydet() { # <e-posta> <şifre> <günlük>
    ajan2 register --sahiplik SIRKET > "$3" 2>&1 &
    kp=$!
    k=""
    i=0
    while [ -z "$k" ]; do
        i=$((i + 1)); [ $i -lt 60 ] || hata "ikinci ajan cihaz kodu yazmadı"; sleep 1
        k="$(sed -n 's/^Kod: \([A-Z0-9-]*\).*/\1/p' "$3")"
    done
    cihaz_onayla "$k" "$1" "$2" || hata "ikinci cihaz kodu onaylanmadı ($1)"
    wait "$kp" || hata "ikinci ajan kaydı başarısız ($1)"
}
cihaz_kaydet "$yeni_eposta" "$gecici" "$is/kayit2.log"
ajan2 > "$is/ajan2.log" 2>&1 &
ajan2_pid=$!
i=0
until [ -S "$is/ajan2.sock" ]; do
    i=$((i + 1)); [ $i -lt 30 ] || hata "ikinci ajanın kanalı açılmadı"; sleep 1
done
tepsi2() { python3 "$is/deploy/e2e/tepsi.py" "$is/ajan2.sock" "$@"; }
tepsi2 api GET /agent/account | jq -e '.durum == 200' >/dev/null || hata "ikinci ajan sunucuya bağlanamadı"
panel_yaz POST "manage/employees/$kisi_id/terminate" "$(jq -n --arg t "$(TZ=Europe/Istanbul date +%F)" '{ayrilis: $t}')" >/dev/null \
    || hata "işten çıkarılamadı"
tepsi2 api GET /agent/account >/dev/null 2>&1 || true
i=0
while kill -0 "$ajan2_pid" 2>/dev/null; do
    i=$((i + 1)); [ $i -lt 30 ] || hata "ayrılanın ajanı kimliği silip durmadı"; sleep 1
done
ajan2_pid=""
grep -q 'çalışanın kaydı kapalı' "$is/ajan2.log" || hata "ajan ayrılma nedenini yazmadı"
[ ! -e "$is/ajan2/device.json" ] || hata "ayrılanın cihaz kimliği silinmedi"
cihaz_kaydet "$eposta" "$yonetici_sifre" "$is/kayit3.log"
[ -e "$is/ajan2/device.json" ] || hata "bilgisayarı devralan kaydedemedi"
echo "    ayrılanın kimliği silindi, bilgisayar yeniden kaydedildi: tamam"

adim "yedek"
dc run --rm backup node server/dist/tools/backup.js --simdi > "$is/yedek.log" 2>&1 || { cat "$is/yedek.log" >&2; hata "yedek alınamadı"; }
# Dosyalar konteynerin kullanıcısına ait ve yalnızca ona açık; okumak için izin verilir.
docker run --rm --user 0 --entrypoint chmod -v "$is/yedek:/y" "gtts-server:$commit" -R a+rX /y
dokum="$(find "$is/yedek/db" -name 'gtts-*.dump.age' | head -n 1)"
[ -n "$dokum" ] || { ls -laR "$is/yedek" >&2; hata "şifreli döküm yok"; }
[ "$(age -d -i "$is/yedek-anahtari.txt" "$dokum" | head -c 5)" = PGDMP ] || hata "döküm ofisin anahtarıyla açılmadı"
[ "$(find "$is/yedek/ekler" -name '*.age' | wc -l)" -eq 1 ] || { ls -laR "$is/yedek" >&2; hata "ek aynada değil"; }
echo "    döküm açıldı (pg_dump), ek aynada"

adim "uçtan uca test geçti: $commit"
