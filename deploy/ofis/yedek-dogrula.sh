#!/bin/sh
# Aylık geri yükleme denemesi (şartname v2 → Operasyon: "Geri yükleme ayda bir test edilir").
# Ofisteki cihazda çalışır; yalnızca Docker gerekir. En yeni veritabanı yedeğini geçici bir PostgreSQL'e
# geri yükler, sayıları yazar, her etkin ekin dosyasının yedekte olduğunu denetler ve rastgele eklerin
# şifresini çözer. Hiçbir şey kalıcı olarak yazılmaz; geçici konteyner sonunda silinir.
#
#   yedek-dogrula.sh <yedek klasörü> <age gizli anahtar dosyası>
#
# Çıkış kodu 0: geri yükleme başarılı. Çıktıyı aylık deneme kaydına ekleyin.
set -eu

[ $# -eq 2 ] || { echo "kullanım: $0 <yedek klasörü> <age gizli anahtar dosyası>" >&2; exit 2; }
DIR=$(cd "$1" && pwd)
KEY=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
[ -r "$KEY" ] || { echo "anahtar dosyası okunamıyor: $KEY" >&2; exit 2; }
DUMP=$(ls -1 "$DIR"/db/ 2>/dev/null | grep -E '^gtts-[0-9]{8}T[0-9]{6}Z\.dump\.age$' | sort | tail -n 1 || true)
[ -n "$DUMP" ] || { echo "yedek klasöründe veritabanı yedeği yok: $DIR/db" >&2; exit 1; }
IMAGE=${GTTS_DOGRULA_IMAGE:-postgres:16-alpine}
AD=gtts-geri-yukleme-$$

trap 'docker rm -f "$AD" >/dev/null 2>&1 || true' EXIT INT TERM
echo "Yedek: $DUMP"
docker run -d --name "$AD" -e POSTGRES_PASSWORD=deneme -e POSTGRES_DB=gtts \
  -v "$DIR:/yedek:ro" -v "$KEY:/anahtar:ro" "$IMAGE" >/dev/null
# İlk kurulum sırasında sunucu yalnızca yerel sokette dinler; TCP'de yanıt verince hazırdır.
i=0
until docker exec "$AD" pg_isready -q -h 127.0.0.1 -U postgres -d gtts; do
  i=$((i + 1)); [ $i -lt 120 ] || { echo "PostgreSQL açılmadı" >&2; exit 1; }
  sleep 1
done
docker exec "$AD" sh -c 'command -v age >/dev/null || apk add --no-cache -q age'

docker exec -i -e DUMP="$DUMP" "$AD" sh -eu <<'IC'
P="psql -X -q -v ON_ERROR_STOP=1 -U postgres -d gtts"
# Yedekteki nesnelerin sahibi ve satır güvenliği politikalarının rolleri (deploy/postgres-init, göçler).
for r in gtts_owner gtts_app gtts_imha gtts_kullanici gtts_app_user gtts_imha_user; do
  $P -c "DO \$\$ BEGIN CREATE ROLE $r NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END \$\$"
done
# EKYP'nin ortak veritabanından gelen döküm yalnızca `synchub` şemasını taşır: eklenti dökümde yoktur.
$P -c "CREATE EXTENSION IF NOT EXISTS btree_gist"
$P -c "ALTER DATABASE gtts SET search_path = synchub, public"
age -d -i /anahtar "/yedek/db/$DUMP" > /tmp/gtts.dump
pg_restore -U postgres -d gtts --exit-on-error /tmp/gtts.dump
rm -f /tmp/gtts.dump

echo "--- Geri yüklenen veritabanı"
$P -A -F ': ' -t -c "
  SELECT 'göç sayısı', count(*)::text FROM schema_migrations
  UNION ALL SELECT 'çalışan', count(*)::text FROM employees
  UNION ALL SELECT 'cihaz', count(*)::text FROM devices
  UNION ALL SELECT 'ham olay', count(*)::text FROM agent_events
  UNION ALL SELECT 'son olay (sunucu zamanı)', coalesce(max(sunucu_zamani)::text, '-') FROM agent_events
  UNION ALL SELECT 'günlük özet', count(*)::text FROM daily_summaries
  UNION ALL SELECT 'görev', count(*)::text FROM tasks
  UNION ALL SELECT 'ek', count(*)::text FROM attachments"

echo "--- Ekler"
$P -A -t -c "SELECT depo_anahtari FROM attachments WHERE durum <> 'IMHA'" > /tmp/anahtarlar
toplam=0; eksik=0
while IFS= read -r k; do
  [ -n "$k" ] || continue
  toplam=$((toplam + 1))
  if [ ! -f "/yedek/ekler/$k.age" ]; then
    eksik=$((eksik + 1)); [ $eksik -le 10 ] && echo "yedekte yok: $k"
  fi
done < /tmp/anahtarlar
echo "kayıtlı ek: $toplam, yedekte olmayan: $eksik"
cozulen=0
for f in $(find /yedek/ekler -type f -name '*.age' | shuf -n 5); do
  age -d -i /anahtar "$f" > /dev/null
  cozulen=$((cozulen + 1))
done
echo "şifresi çözülen örnek ek: $cozulen"
[ $eksik -eq 0 ] || { echo "SONUÇ: BAŞARISIZ ($eksik ekin dosyası yedekte yok)"; exit 1; }
IC
echo "SONUÇ: BAŞARILI"
