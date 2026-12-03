#!/bin/sh
# Günlük yedek çekme (şartname v2 → Operasyon: "günlük şifreli yedeği, ofisteki bir cihaza alınır").
# Ofisteki cihazda (NAS ya da ofis sunucusu) her gün, sunucunun yedeğinden sonra çalışır (ör. 06:00):
#   0 6 * * *  /opt/gtts/yedek-cek.sh gtts.sirket.com /volume1/gtts-yedek
# Sunucudaki gtts-yedek hesabı yalnızca yedek klasörünü okuyabilir (README → Yedekleme). Dosyalar
# şifrelidir; çözme anahtarı bu cihazda durmaz.
#
#   yedek-cek.sh <sunucu> <hedef klasör>
#   GTTS_YEDEK_ANAHTARI   SSH anahtarı (varsayılan ~/.ssh/gtts_yedek)
#   GTTS_YEDEK_GUN        ofiste tutulacak veritabanı yedeği günü (varsayılan 30)
#
# Veritabanı yedekleri sunucuda silinse de burada GTTS_YEDEK_GUN gün kalır (sunucu ele geçirilirse
# yedekler de gitmesin). Ek aynası sunucudakini izler: imha edilen ek sunucuda 14 gün silinen/ altında
# durur, sonra buradan da kalkar. Cihazın anlık görüntü (snapshot) özelliği varsa açık tutun.
set -eu

[ $# -eq 2 ] || { echo "kullanım: $0 <sunucu> <hedef klasör>" >&2; exit 2; }
SUNUCU=$1
HEDEF=$2
ANAHTAR=${GTTS_YEDEK_ANAHTARI:-$HOME/.ssh/gtts_yedek}
GUN=${GTTS_YEDEK_GUN:-30}
SSH="ssh -i $ANAHTAR -o BatchMode=yes -o ServerAliveInterval=30"
mkdir -p "$HEDEF/db"

# Sunucu yedeği boş ya da bozuksa hiçbir şey silinmesin.
rsync -e "$SSH" "gtts-yedek@$SUNUCU:durum.json" "$HEDEF/.durum.json.yeni"
grep -q '"db_dosyasi"' "$HEDEF/.durum.json.yeni" || { echo "sunucuda durum.json yok ya da bozuk; çekilmedi" >&2; exit 1; }

rsync -a --partial-dir=.rsync-yarim -e "$SSH" "gtts-yedek@$SUNUCU:db/" "$HEDEF/db/"
rsync -a --delete --delay-updates --partial-dir=.rsync-yarim -e "$SSH" "gtts-yedek@$SUNUCU:ekler/" "$HEDEF/ekler/"
rsync -a --delete --delay-updates --partial-dir=.rsync-yarim -e "$SSH" "gtts-yedek@$SUNUCU:silinen/" "$HEDEF/silinen/"
mv "$HEDEF/.durum.json.yeni" "$HEDEF/durum.json"

find "$HEDEF/db" -name 'gtts-*.dump.age' -mtime +"$GUN" -delete

# Tazelik: son yedek 26 saatten eskiyse uyar (sunucu da YEDEK alarmı verir).
son=$(ls -1 "$HEDEF/db" | grep -E '^gtts-[0-9]{8}T[0-9]{6}Z\.dump\.age$' | sort | tail -n 1)
echo "çekildi: $son, $(find "$HEDEF/ekler" -type f | wc -l | tr -d ' ') ek dosyası"
if [ -n "$(find "$HEDEF/db/$son" -mmin +1560)" ]; then echo "UYARI: son yedek 26 saatten eski" >&2; exit 1; fi
