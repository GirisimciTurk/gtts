#!/usr/bin/env bash
# Moves SyncHUB from its own server to the EKYP server and into EKYP's database. Runs on the administrator's
# computer; asks for the EKYP server's root password once (the connection is shared). README.md in this folder.
#
#   tasi.sh hazirla   no downtime: checks the EKYP server, builds the images on the OLD server and copies them
#   tasi.sh tasi      the move: ~5 minutes without SyncHUB (installed agents keep recording and send later)
#   tasi.sh geri      back to the old server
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
COMMIT=$(git -C "$REPO" rev-parse --short=7 HEAD)
ED=/opt/gtts/deploy # old server
GELEN=/opt/synchub/gelen

hazirla() {
	[ -z "$(git -C "$REPO" status --porcelain -- server packages tools/dev-crm tools/deneme-panel deploy ':!tools/ekyp-local.sh')" ] \
		|| die "commit edilmemiş değişiklik var; kurulacak sürüm commit'ten alınır"
	step "EKYP sunucusu denetleniyor"
	git -C "$REPO" archive HEAD:deploy/ekyp | yeni "install -d -m 700 /opt/synchub/kur $GELEN && tar -x -C /opt/synchub/kur"
	yeni "bash /opt/synchub/kur/kur.sh denetle"
	step "İmajlar eski sunucuda derleniyor ($COMMIT)"
	eski "rm -rf /opt/synchub-tasi && mkdir -p /opt/synchub-tasi/kaynak"
	git -C "$REPO" archive HEAD | eski "tar -x -C /opt/synchub-tasi/kaynak"
	eski "cd /opt/synchub-tasi/kaynak && docker build -q -t gtts-server:$COMMIT -f deploy/server.Dockerfile . && docker build -q -t gtts-deneme-crm:$COMMIT -f deploy/deneme-crm.Dockerfile ."
	step "İmajlar EKYP sunucusuna kopyalanıyor"
	eski "docker save gtts-server:$COMMIT gtts-deneme-crm:$COMMIT | gzip -1" | yeni "gunzip | docker load"
	echo "$COMMIT" | yeni "cat > $GELEN/surum"
	yeni "cd /opt/synchub/kur && GTTS_SURUM=$COMMIT POSTGRES_OWNER_PASSWORD=x GTTS_APP_PASSWORD=x GTTS_DOMAIN=x BACKUP_AGE_RECIPIENTS=x RUSTFS_ACCESS_KEY=x RUSTFS_SECRET_KEY=x docker compose pull -q rustfs clamav"
	echo; echo "Hazır. Taşımak için: $0 tasi"
}

# Old server exactly as before: services up, the gateway's proxy fragment instead of the bridge.
eski_ac() {
	eski "cd $ED && rm -f caddy-ek/kopru.caddy
		[ ! -f /opt/synchub-tasi/deneme-crm.caddy ] || mv /opt/synchub-tasi/deneme-crm.caddy caddy-ek/deneme-crm.caddy
		docker compose up -d --no-build rustfs server deneme-crm backup
		docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile"
}
yarida() {
	trap - EXIT
	printf '\n✗ taşıma yarıda kaldı; eski sunucu geri açılıyor\n' >&2
	eski_ac || echo "✗ eski sunucu açılamadı: $ESKI, $ED" >&2
	yeni "bash /opt/synchub/kur/kur.sh kaldir" || echo "✗ yeni sunucu temizlenemedi: kur.sh kaldir" >&2
	exit 1
}

tasi() {
	yeni "test -s $GELEN/surum" || die "önce: $0 hazirla"
	[ "$(yeni "cat $GELEN/surum")" = "$COMMIT" ] || die "hazırlanan sürüm bu commit değil; yeniden: $0 hazirla"
	yeni "bash /opt/synchub/kur/kur.sh denetle"
	# Until the bridge is in place any failure brings the old server back and cleans up the new one.
	# EXIT, not ERR: `die` and Ctrl+C must be covered too.
	trap yarida EXIT
	step "Eski sunucu durduruluyor (bilgisayarlar kaydetmeye devam eder, sonra gönderir)"
	eski "cd $ED && docker compose stop server deneme-crm backup rustfs"
	step "Veri alınıyor"
	eski "set -e; umask 077; cd /opt/synchub-tasi; c=gtts-postgres-1
		docker exec \$c pg_dump -U gtts_owner -d gtts --format=custom > eski.dump
		bash kaynak/deploy/ekyp/veritabani.sh sayim | docker exec -i \$c psql -X -At -U gtts_owner -d gtts > sayim.eski
		bash kaynak/deploy/ekyp/veritabani.sh donustur eski.dump synchub.dump
		cp $ED/.env env; [ -s kopru-sirri ] || openssl rand -hex 32 > kopru-sirri
		tar -c --numeric-owner -C $ED/secrets -f secrets.tar .
		tar -c -C $ED/depo -f depo.tar .
		tar -c --numeric-owner -C /var/backups/gtts -f yedek.tar .
		for v in rustfsdata denemecrm; do tar -c --numeric-owner -C \$(docker volume inspect gtts_\$v --format '{{.Mountpoint}}') -f \$v.tar .; done"
	eski "tar -cz -C /opt/synchub-tasi synchub.dump sayim.eski env kopru-sirri secrets.tar depo.tar yedek.tar rustfsdata.tar denemecrm.tar" | yeni "umask 077; tar -xz -C $GELEN"
	step "EKYP sunucusuna kuruluyor"
	yeni "bash /opt/synchub/kur/kur.sh veri && bash /opt/synchub/kur/kur.sh ac"
	step "Eski adres yeni sunucuya yönlendiriliyor"
	# kopru.caddy replaces the gateway's fragment; the old one is kept for `geri`.
	eski "set -e; cd $ED; sed \"s/@KOPRU_SIRRI@/\$(cat /opt/synchub-tasi/kopru-sirri)/\" /opt/synchub-tasi/kaynak/deploy/ekyp/kopru.caddy > /opt/synchub-tasi/kopru.caddy
		[ ! -f caddy-ek/deneme-crm.caddy ] || mv caddy-ek/deneme-crm.caddy /opt/synchub-tasi/deneme-crm.caddy
		install -m 600 /opt/synchub-tasi/kopru.caddy caddy-ek/kopru.caddy
		docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile"
	local alan; alan=$(eski "grep '^GTTS_DOMAIN=' $ED/.env | cut -d= -f2")
	for _ in $(seq 1 20); do curl -fsS "https://$alan/api/v1/health" 2>/dev/null | grep "\"commit\":\"$COMMIT\"" >/dev/null && break; sleep 2; done
	curl -fsS "https://$alan/api/v1/health" | grep "\"commit\":\"$COMMIT\"" >/dev/null || die "eski adres yeni sunucudan yanıt almıyor"
	trap - EXIT
	yeni "rm -rf $GELEN" # secrets and the dump; everything is in place now
	echo; echo "✓ SyncHUB artık https://synchub.ekyp.tr adresinde, EKYP veritabanında. Eski veri $ESKI üzerinde duruyor; geri dönüş: $0 geri"
}

geri() {
	echo "Dikkat: taşımadan SONRA yeni sunucuda oluşan kayıtlar eski sunucuya aktarılmaz."
	read -r -p "Eski sunucuya dönülsün mü? (evet) " c; [ "$c" = evet ] || die "vazgeçildi"
	eski_ac
	yeni "cd /opt/synchub && docker compose stop"
	echo "✓ Eski sunucu açık. EKYP sunucusundaki veri duruyor; silmek için orada: bash /opt/synchub/kur/kur.sh kaldir"
}

case "${1:-}" in
hazirla | tasi | geri) "$1" ;;
*) sed -n '2,11p' "$0"; exit 2 ;;
esac
