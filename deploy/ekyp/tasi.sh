#!/usr/bin/env bash
# Moves SyncHUB with its database from its own server to the EKYP server. Runs on the administrator's
# computer; asks for the EKYP server's root password once (the connection is shared). README.md in this folder.
#
#   tasi.sh hazirla   no downtime: checks the EKYP server, switches its Docker on, builds the images on the OLD
#                     server and copies them
#   tasi.sh tasi      the move: ~5 minutes without SyncHUB (installed agents keep recording and send later)
#   tasi.sh geri      back to the old server
#   tasi.sh guncelle  after the move: builds this commit on the old server and installs it (SyncHUB restarts)
#   tasi.sh yonetim   names the top administrator account (kur.sh yonetim)
#   tasi.sh calisanlar   asks for the EKYP e-mails of the employees (kur.sh calisanlar), before `herkese ac`
#   tasi.sh herkese ac|kapat   SyncHUB for every EKYP account
#
# ESKI / YENI override the ssh targets.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
ESKI=${ESKI:-root@179.67.227.16}
YENI=${YENI:-root@72.62.116.232}
SOKET="${XDG_RUNTIME_DIR:-/tmp}/synchub-tasi-%C"
eski() { ssh -i "$HOME/.ssh/id_gtts" -o ServerAliveInterval=30 "$ESKI" "$@"; }
yeni() { ssh -o ControlMaster=auto -o "ControlPath=$SOKET" -o ControlPersist=1h -o ServerAliveInterval=30 "$YENI" "$@"; }
step() { printf '\n==> %s\n' "$*"; }
die() { printf '✗ %s\n' "$*" >&2; exit 1; }
# The version is the last commit that changed what goes into the images; changes to these scripts need no new build.
COMMIT=$(git -C "$REPO" log -1 --format=%H -- server packages tools/dev-crm tools/deneme-panel assets deploy/server.Dockerfile \
	deploy/deneme-crm.Dockerfile package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json | cut -c1-7)
ED=/opt/gtts/deploy # old server
GELEN=/opt/synchub/gelen

hazirla() {
	[ -z "$(git -C "$REPO" status --porcelain -- server packages tools/dev-crm tools/deneme-panel deploy ':!tools/ekyp-local.sh')" ] \
		|| die "commit edilmemiş değişiklik var; kurulacak sürüm commit'ten alınır"
	step "EKYP sunucusu denetleniyor"
	git -C "$REPO" archive HEAD:deploy/ekyp | yeni "install -d -m 700 /opt/synchub/kur $GELEN && tar -x -C /opt/synchub/kur"
	yeni "bash /opt/synchub/kur/kur.sh docker && bash /opt/synchub/kur/kur.sh denetle"
	eski "getent ahostsv4 synchub.ekyp.tr >/dev/null" || die "eski sunucu synchub.ekyp.tr adresini henüz bulamıyor (DNS yayılıyor); biraz sonra yeniden deneyin"
	step "İmajlar eski sunucuda derleniyor ($COMMIT)"
	eski "rm -rf /opt/synchub-tasi && mkdir -p /opt/synchub-tasi/kaynak"
	git -C "$REPO" archive HEAD | eski "tar -x -C /opt/synchub-tasi/kaynak"
	eski "cd /opt/synchub-tasi/kaynak && docker build -q -t gtts-server:$COMMIT -f deploy/server.Dockerfile . && docker build -q -t gtts-deneme-crm:$COMMIT -f deploy/deneme-crm.Dockerfile ."
	step "İmajlar EKYP sunucusuna kopyalanıyor"
	eski "docker save gtts-server:$COMMIT gtts-deneme-crm:$COMMIT | gzip -1" | yeni "gunzip | docker load"
	echo "$COMMIT" | yeni "cat > $GELEN/surum"
	yeni "cd /opt/synchub/kur && GTTS_SURUM=$COMMIT POSTGRES_OWNER_PASSWORD=x GTTS_APP_PASSWORD=x GTTS_DOMAIN=x BACKUP_AGE_RECIPIENTS=x RUSTFS_ACCESS_KEY=x RUSTFS_SECRET_KEY=x docker compose pull -q postgres rustfs clamav"
	echo; echo "Hazır. Taşımak için: $0 tasi"
}

# Caddy reads the folder's Caddyfile from stdin: the container may still see an older copy of that file (single-file
# mount), and loading that one took gtcodebase.tech (Gitea) down on 16 December 2026.
# Old server exactly as before: services up, the gateway's proxy fragment instead of the bridge.
ESKI_AC="cd $ED && rm -f caddy-ek/kopru.caddy
	[ ! -f /opt/synchub-tasi/deneme-crm.caddy ] || mv /opt/synchub-tasi/deneme-crm.caddy caddy-ek/deneme-crm.caddy
	docker compose up -d --no-build postgres rustfs server deneme-crm backup
	docker compose exec -T caddy caddy reload --config - --adapter caddyfile < Caddyfile"
# The old server also does this BY ITSELF if the move is not finished in time: when this computer loses its
# connection it cannot tell the old server to come back.
SIGORTA=synchub-geri
SIGORTA_DK=${SIGORTA_DK:-30}
sigorta_kur() {
	printf '%s\n' "$ESKI_AC" | eski "cat > /opt/synchub-tasi/geri.sh
		systemctl stop $SIGORTA.timer $SIGORTA.service 2>/dev/null; systemctl reset-failed $SIGORTA.service 2>/dev/null
		systemd-run -q --unit $SIGORTA --on-active=${SIGORTA_DK}min bash /opt/synchub-tasi/geri.sh && systemctl is-active --quiet $SIGORTA.timer"
}
eski_ac() {
	eski "$ESKI_AC" && eski "systemctl stop $SIGORTA.timer 2>/dev/null; true"
}
yarida() {
	trap - EXIT
	printf '\n✗ taşıma yarıda kaldı; eski sunucu geri açılıyor\n' >&2
	eski_ac || echo "✗ eski sunucuya ulaşılamadı; en geç $SIGORTA_DK dakika içinde kendiliğinden açılır ($ESKI, $ED)" >&2
	yeni "bash /opt/synchub/kur/kur.sh kaldir" || echo "✗ yeni sunucu temizlenemedi: kur.sh kaldir" >&2
	exit 1
}

tasi() {
	yeni "test -s $GELEN/surum" || die "önce: $0 hazirla"
	[ "$(yeni "cat $GELEN/surum")" = "$COMMIT" ] || die "hazırlanan sürüm bu commit değil; yeniden: $0 hazirla"
	yeni "bash /opt/synchub/kur/kur.sh denetle"
	step "Paketler ve eski yedekler kopyalanıyor (SyncHUB açık; yavaş hatta 10 dakikayı bulabilir)"
	eski "tar -c -C $ED/depo -f - ." | yeni "umask 077; cat > $GELEN/depo.tar"
	eski "tar -c --numeric-owner -C /var/backups/gtts -f - ." | yeni "umask 077; cat > $GELEN/yedek.tar"
	sigorta_kur || die "eski sunucuda kendiliğinden geri açılma kurulamadı; hiçbir şey değiştirilmedi"
	# Until the bridge is in place any failure brings the old server back and cleans up the new one.
	# EXIT, not ERR: `die` and Ctrl+C must be covered too.
	trap yarida EXIT
	step "Eski sunucu durduruluyor (bilgisayarlar kaydetmeye devam eder, sonra gönderir)"
	eski "cd $ED && docker compose stop server deneme-crm backup rustfs"
	step "Veri alınıyor"
	eski "set -e; umask 077; cd /opt/synchub-tasi; c=gtts-postgres-1
		docker exec -i \$c psql -X -At -v ON_ERROR_STOP=1 -U gtts_owner -d gtts < kaynak/deploy/ekyp/sayim.sql > sayim.eski
		[ -s sayim.eski ]
		# The data folder is copied as it is (same PostgreSQL image on both sides), so the server must be stopped.
		(cd $ED && docker compose stop postgres)
		cp $ED/.env env; [ -s kopru-sirri ] || openssl rand -hex 32 > kopru-sirri
		tar -c --numeric-owner -C $ED/secrets -f secrets.tar .
		for v in pgdata rustfsdata denemecrm; do tar -c --numeric-owner -C \$(docker volume inspect gtts_\$v --format '{{.Mountpoint}}') -f \$v.tar .; done"
	eski "tar -cz -C /opt/synchub-tasi sayim.eski env kopru-sirri secrets.tar pgdata.tar rustfsdata.tar denemecrm.tar" | yeni "umask 077; tar -xz -C $GELEN"
	step "EKYP sunucusuna kuruluyor"
	yeni "bash /opt/synchub/kur/kur.sh veri && bash /opt/synchub/kur/kur.sh ac"
	step "Eski adres yeni sunucuya yönlendiriliyor"
	# kopru.caddy replaces the gateway's fragment; the old one is kept for `geri`.
	eski "set -e; systemctl is-active --quiet $SIGORTA.timer || { echo 'süre doldu; eski sunucu kendini geri açtı' >&2; exit 1; }
		cd $ED; sed \"s/@KOPRU_SIRRI@/\$(cat /opt/synchub-tasi/kopru-sirri)/\" /opt/synchub-tasi/kaynak/deploy/ekyp/kopru.caddy > /opt/synchub-tasi/kopru.caddy
		[ ! -f caddy-ek/deneme-crm.caddy ] || mv caddy-ek/deneme-crm.caddy /opt/synchub-tasi/deneme-crm.caddy
		install -m 600 /opt/synchub-tasi/kopru.caddy caddy-ek/kopru.caddy
		docker compose exec -T caddy caddy reload --config - --adapter caddyfile < Caddyfile
		systemctl stop $SIGORTA.timer"
	local alan; alan=$(eski "grep '^GTTS_DOMAIN=' $ED/.env | cut -d= -f2")
	for _ in $(seq 1 20); do curl -fsS "https://$alan/api/v1/health" 2>/dev/null | grep "\"commit\":\"$COMMIT\"" >/dev/null && break; sleep 2; done
	curl -fsS "https://$alan/api/v1/health" | grep "\"commit\":\"$COMMIT\"" >/dev/null || die "eski adres yeni sunucudan yanıt almıyor"
	trap - EXIT
	yeni "touch /opt/synchub/tasindi && rm -rf $GELEN" # secrets and data copies; everything is in place now
	eski "cd /opt/synchub-tasi && rm -f env *.tar"
	echo; echo "✓ SyncHUB artık https://synchub.ekyp.tr adresinde. Eski veri $ESKI üzerinde duruyor; geri dönüş: $0 geri"
}

geri() {
	echo "Dikkat: taşımadan SONRA yeni sunucuda oluşan kayıtlar eski sunucuya aktarılmaz."
	read -r -p "Eski sunucuya dönülsün mü? (evet) " c; [ "$c" = evet ] || die "vazgeçildi"
	eski_ac
	yeni "cd /opt/synchub && docker compose stop"
	echo "✓ Eski sunucu açık. EKYP sunucusundaki veri duruyor; silmek için orada: bash /opt/synchub/kur/kur.sh kaldir --veriyi-sil"
}

kur_kopyala() { git -C "$REPO" archive HEAD:deploy/ekyp | yeni "tar -x -C /opt/synchub/kur"; }

guncelle() {
	[ -z "$(git -C "$REPO" status --porcelain -- server packages tools/dev-crm tools/deneme-panel deploy)" ] \
		|| die "commit edilmemiş değişiklik var; kurulacak sürüm commit'ten alınır"
	yeni "test -e /opt/synchub/tasindi" || die "SyncHUB henüz taşınmamış"
	step "İmajlar eski sunucuda derleniyor ($COMMIT)"
	# Not /opt/synchub-tasi: that folder holds what `geri` needs.
	eski "rm -rf /opt/synchub-derle && mkdir -p /opt/synchub-derle"
	git -C "$REPO" archive HEAD | eski "tar -x -C /opt/synchub-derle"
	eski "cd /opt/synchub-derle && docker build -q -t gtts-server:$COMMIT -f deploy/server.Dockerfile . && docker build -q -t gtts-deneme-crm:$COMMIT -f deploy/deneme-crm.Dockerfile ."
	step "İmajlar EKYP sunucusuna kopyalanıyor"
	eski "docker save gtts-server:$COMMIT gtts-deneme-crm:$COMMIT | gzip -1" | yeni "gunzip | docker load"
	kur_kopyala
	yeni "bash /opt/synchub/kur/kur.sh guncelle $COMMIT"
	eski "rm -rf /opt/synchub-derle"
	echo; echo "✓ SyncHUB güncellendi ($COMMIT)"
}
yonetim() { kur_kopyala; yeni -t "bash /opt/synchub/kur/kur.sh yonetim"; }
calisanlar() { kur_kopyala; yeni -t "bash /opt/synchub/kur/kur.sh calisanlar"; }
herkese() {
	case "${1:-}" in ac | kapat) ;; *) die "$0 herkese ac|kapat" ;; esac
	kur_kopyala; yeni "bash /opt/synchub/kur/kur.sh herkese $1"
}

case "${1:-}" in
hazirla | tasi | geri | guncelle | yonetim | calisanlar | herkese) "$@" ;;
*) sed -n '2,16p' "$0"; exit 2 ;;
esac
