#!/bin/sh
# Ofisteki cihazın yedekleri çekeceği salt okunur hesabı kurar (README → Yedekleme). Sunucuda root
# olarak, bir kez ve ofis cihazının SSH açık anahtarı değiştiğinde çalıştırılır:
#   sudo deploy/yedek-erisimi.sh ofis-nas.pub
# gtts-yedek hesabı yalnızca rsync ile ve yalnızca yedek klasörünü okuyabilir (rrsync -ro): kabuk açamaz,
# yönlendirme yapamaz, yazamaz. Yedek servisi (konteynerde uid 1000) dosyaları bu hesabın grubuyla yazar.
set -eu

[ $# -eq 1 ] && [ -r "$1" ] || { echo "kullanım: $0 <ofis cihazının SSH açık anahtarı>" >&2; exit 2; }
DIR=${BACKUP_HOST_DIR:-/var/backups/gtts}
RRSYNC=$(command -v rrsync || ls /usr/share/doc/rsync/scripts/rrsync 2>/dev/null || true)
[ -n "$RRSYNC" ] || { echo "rrsync bulunamadı (rsync paketi 3.2.4+ gerekir: apt install rsync)" >&2; exit 1; }
KEY=$(grep -E '^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp[0-9]+) ' "$1" | head -n 1)
[ -n "$KEY" ] || { echo "geçerli bir SSH açık anahtarı değil: $1" >&2; exit 1; }

id gtts-yedek >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/gtts-yedek --shell /bin/sh gtts-yedek
# Klasör: sahibi konteynerdeki node kullanıcısı, grubu gtts-yedek (setgid: yeni dosyalar bu grupla).
install -d -o 1000 -g gtts-yedek -m 2750 "$DIR"
find "$DIR" -mindepth 1 -type d -exec chgrp gtts-yedek {} + -exec chmod 2750 {} +
find "$DIR" -type f -exec chgrp gtts-yedek {} + -exec chmod 0640 {} +

install -d -o gtts-yedek -g gtts-yedek -m 0700 /var/lib/gtts-yedek/.ssh
printf 'command="%s -ro %s",restrict %s\n' "$RRSYNC" "$DIR" "$KEY" > /var/lib/gtts-yedek/.ssh/authorized_keys
chown gtts-yedek:gtts-yedek /var/lib/gtts-yedek/.ssh/authorized_keys
chmod 0600 /var/lib/gtts-yedek/.ssh/authorized_keys
echo "gtts-yedek hazır: $DIR (yalnızca okuma)"
