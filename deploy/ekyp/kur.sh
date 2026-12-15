#!/usr/bin/env bash
# SyncHUB on the EKYP server — runs there as ROOT, from /opt/synchub/kur (tasi.sh copies it and calls the steps).
#
#   kur.sh denetle   changes nothing: is the server ready for the move?
#   kur.sh veri      secrets, volumes and the database from /opt/synchub/gelen
#   kur.sh ac        EKYP sign-in client, services, Caddy; waits until healthy
#   kur.sh esles     changes nothing: which SyncHUB people can sign in with an EKYP account
#   kur.sh kaldir    undo: stops the services, drops the schema and the site (EKYP stays as it was)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KOK=/opt/synchub
APP=/opt/ekyptr-backend
API_ENV=$APP/.env
DOMAIN=synchub.ekyp.tr
EK=/etc/caddy/ek
ESKI_IP=${ESKI_IP:-179.67.227.16}
ESKI_ALAN=${ESKI_ALAN:-179-67-227-16.sslip.io}
PORTS="8790 8791 8792 8793"

step() { printf '\n== %s ==\n' "$*"; }
die() { printf '✗ %s\n' "$*" >&2; exit 1; }
ok() { printf '  ✓ %s\n' "$*"; }
[ "$(id -u)" -eq 0 ] || die "root olarak çalıştırın"
env_get() { grep -E "^$2=" "$1" 2>/dev/null | tail -1 | cut -d= -f2- || true; }
env_set() { # dosya anahtar değer; dosyanın sahibi ve izni korunur
	local tmp; tmp="$(mktemp)"
	grep -vE "^$2=" "$1" >"$tmp" || true
	printf '%s=%s\n' "$2" "$3" >>"$tmp"
	cat "$tmp" >"$1"; rm -f "$tmp"
}
compose() { docker compose --project-directory "$KOK" -f "$KOK/docker-compose.yml" "$@"; }
psql_db() { sudo -u postgres psql -X -At -v ON_ERROR_STOP=1 -d ekyptr "$@"; }

denetle() {
	local hata=0 bos
	kontrol() { if eval "$2" >/dev/null 2>&1; then ok "$1"; else printf '  ✗ %s\n' "$1 — $3"; hata=1; fi; }
	kontrol "docker compose" "docker compose version" "kurulu değil"
	kontrol "PostgreSQL 16 ve ekyptr veritabanı" "[ \"\$(psql_db -c 'SHOW server_version_num' | cut -c1-2)\" = 16 ]" "başka sürüm ya da erişilemiyor"
	kontrol "synchub şeması henüz yok" "[ \"\$(psql_db -c \"SELECT count(*) FROM pg_namespace WHERE nspname='synchub'\")\" = 0 ]" "yarım kalmış taşıma: kur.sh kaldir"
	kontrol "EKYP yedeği synchub şemasını atlıyor" "grep -q -- --exclude-schema=synchub $APP/backup.sh" "backend'in bu değişikliği içeren sürümü önce yayına alınmalı (yoksa EKYP yedeği bozulur)"
	kontrol "son EKYP yedeği başarılı" "[ \"\$(systemctl show -p Result --value ekyptr-backup.service)\" = success ]" "önce yedek düzeltilmeli: journalctl -u ekyptr-backup"
	kontrol "EKYP API'si SyncHUB'ı tek giriş istemcisi olarak tanıyor" "grep -q OIDC_SYNCHUB_CLIENT_ID $APP/ekyptr-api" "backend'in yeni sürümü önce yayına alınmalı"
	kontrol "EKYP tek giriş sağlayıcısı açık" "[ -n \"\$(env_get $API_ENV OIDC_ISSUER)\" ]" "install-verimx7.sh çalıştırılmamış"
	kontrol "EKYP Caddyfile'ı $EK parçalarını okuyor" "grep -q '^import $EK/' $APP/Caddyfile" "backend'in yeni sürümü önce yayına alınmalı"
	kontrol "$DOMAIN bu sunucuyu gösteriyor" "getent ahostsv4 $DOMAIN | awk '{print \$1}' | grep -qxF \"\$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')\"" "DNS A kaydı eklenmeli"
	for p in $PORTS; do kontrol "$p portu boş" "! ss -Hltn 'sport = :$p' | grep -q ." "başka bir program kullanıyor"; done
	bos=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
	kontrol "kullanılabilir bellek ${bos} MB (en az 2500)" "[ $bos -ge 2500 ]" "ClamAV tek başına ~1,1 GB ister; EKYP aramalarıyla aynı makine"
	kontrol "boş disk en az 8 GB" "[ \$(df -Pm /opt | awk 'NR==2{print \$4}') -ge 8000 ]" "yer açın"
	[ $hata = 0 ] || die "sunucu hazır değil; hiçbir şey değiştirilmedi"
	echo "Sunucu hazır."
}

veri() {
	local g=$KOK/gelen v
	step "Sırlar ve ayarlar"
	install -d -m 755 "$KOK" "$KOK/depo"; install -d -o 1000 -g 1000 -m 700 "$KOK/secrets"
	install -m 644 "$HERE/docker-compose.yml" "$KOK/docker-compose.yml"
	install -m 600 "$g/env" "$KOK/.env"
	env_set "$KOK/.env" GTTS_DOMAIN "$DOMAIN"
	env_set "$KOK/.env" GTTS_SURUM "$(cat "$g/surum")"
	tar -x --numeric-owner -C "$KOK/secrets" -f "$g/secrets.tar"
	rm -f "$KOK/secrets/deneme-crm-sifre" # no passwords any more: people sign in with EKYP
	[ -s "$KOK/secrets/ekyp-sso-secret" ] || openssl rand -hex 32 >"$KOK/secrets/ekyp-sso-secret"
	chown -R 1000:1000 "$KOK/secrets"; find "$KOK/secrets" -type f -exec chmod 600 {} +
	tar -x -C "$KOK/depo" -f "$g/depo.tar"; chmod -R a+rX "$KOK/depo"
	# Same reading account as before (../yedek-erisimi.sh sets up the office device's key).
	v=$(env_get "$KOK/.env" BACKUP_HOST_DIR); v=${v:-/var/backups/gtts}
	id gtts-yedek >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/gtts-yedek --shell /bin/sh gtts-yedek
	install -d -o 1000 -g gtts-yedek -m 2750 "$v"
	tar -x --numeric-owner -C "$v" -f "$g/yedek.tar"; chown -R 1000:gtts-yedek "$v"
	step "Veri birimleri"
	for v in rustfsdata denemecrm; do
		docker volume create "synchub_$v" >/dev/null
		tar -x --numeric-owner -C "$(docker volume inspect "synchub_$v" --format '{{.Mountpoint}}')" -f "$g/$v.tar"
		ok "$v"
	done
	step "Veritabanı (ekyptr → synchub şeması)"
	# Read key by key: the file is in Compose's format, not a shell script (values may contain spaces and < >).
	POSTGRES_OWNER_PASSWORD=$(env_get "$KOK/.env" POSTGRES_OWNER_PASSWORD) \
		GTTS_APP_PASSWORD=$(env_get "$KOK/.env" GTTS_APP_PASSWORD) \
		GTTS_IMHA_PASSWORD=$(env_get "$KOK/.env" GTTS_IMHA_PASSWORD) \
		bash "$HERE/veritabani.sh" yukle "$g/synchub.dump"
	bash "$HERE/veritabani.sh" sayim | psql_db -F '|' >"$g/sayim.yeni"
	diff "$g/sayim.eski" "$g/sayim.yeni" || die "satır sayıları eski sunucuyla tutmuyor"
	ok "$(wc -l <"$g/sayim.yeni") tablonun satır sayıları eski sunucuyla aynı"
}

ac() {
	local sir kopru
	step "EKYP: SyncHUB tek giriş istemcisi"
	cp -a "$API_ENV" "$API_ENV.bak-synchub-$(date +%Y%m%d%H%M%S)"
	sir=$(cat "$KOK/secrets/ekyp-sso-secret")
	env_set "$API_ENV" OIDC_SYNCHUB_CLIENT_ID synchub
	env_set "$API_ENV" OIDC_SYNCHUB_CLIENT_SECRET "$sir"
	env_set "$API_ENV" OIDC_SYNCHUB_REDIRECT_URIS "https://$DOMAIN/deneme-crm/panel/sso/donus"
	# Meetings are sent to the Time Service; straight to the new address instead of through the old one.
	[ -z "$(env_get "$API_ENV" GTTS_WEBHOOK_URL)" ] || env_set "$API_ENV" GTTS_WEBHOOK_URL "https://$DOMAIN"
	systemctl restart ekyptr-api
	for _ in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:8080/oidc/.well-known/openid-configuration && break; sleep 1; done
	curl -fsS -o /dev/null http://127.0.0.1:8080/oidc/.well-known/openid-configuration \
		|| die "EKYP API açılmadı: journalctl -u ekyptr-api -n 50 (önceki ayarlar $API_ENV.bak-synchub-*)"
	ok "EKYP API"

	step "Servisler"
	compose up -d
	for _ in $(seq 1 60); do curl -fsS http://127.0.0.1:8790/api/v1/health 2>/dev/null | grep '"durum":"ok"' >/dev/null && break; sleep 2; done
	curl -fsS http://127.0.0.1:8790/api/v1/health | grep '"durum":"ok"' >/dev/null || die "Zaman Servisi açılmadı: docker logs synchub-server-1"
	for _ in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:8791/jwks 2>/dev/null && break; sleep 1; done
	curl -fsS -o /dev/null http://127.0.0.1:8791/jwks || die "ağ geçidi açılmadı: docker logs synchub-gateway-1"
	ok "Zaman Servisi ve ağ geçidi"

	step "Caddy"
	kopru=$(cat "$KOK/gelen/kopru-sirri")
	install -d -m 755 "$EK"
	install -m 644 "$KOK/secrets/device-ca.pem" "$EK/synchub-device-ca.pem"
	sed -e "s/@KOPRU_SIRRI@/$kopru/" -e "s/@ESKI_IP@/$ESKI_IP/" "$HERE/synchub.caddy" >"$EK/synchub.caddy"
	chown root:caddy "$EK/synchub.caddy"; chmod 640 "$EK/synchub.caddy"
	cp -a /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-synchub
	install -m 644 "$APP/Caddyfile" /etc/caddy/Caddyfile
	if ! caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
		cp -a /etc/caddy/Caddyfile.bak-synchub /etc/caddy/Caddyfile; rm -f "$EK/synchub.caddy"
		die "Caddyfile geçersiz; eskisi geri kondu"
	fi
	systemctl reload caddy
	for _ in $(seq 1 60); do curl -fsS "https://$DOMAIN/api/v1/health" >/dev/null 2>&1 && break; sleep 2; done
	curl -fsS "https://$DOMAIN/api/v1/health" | grep '"durum":"ok"' >/dev/null || die "https://$DOMAIN yanıt vermiyor (sertifika/DNS?): journalctl -u caddy -n 50"
	ok "https://$DOMAIN"
	systemctl start --wait ekyptr-backup.service && ok "EKYP yedeği şema eklendikten sonra da alınıyor" \
		|| die "EKYP yedeği başarısız: journalctl -u ekyptr-backup -n 50"
	esles
}

# One database now: who can sign in is a single query.
esles() {
	step "EKYP hesabıyla girebilecek personel"
	sudo -u postgres psql -X -d ekyptr -c "
	SELECT e.ad_soyad AS personel,
	       CASE WHEN e.eposta IS NULL THEN 'SyncHUB''da e-postası yok'
	            WHEN u.id IS NULL THEN 'bu e-postayla EKYP hesabı yok'
	            WHEN NOT u.email_verified THEN 'EKYP e-postası doğrulanmamış'
	            WHEN a.user_id IS NULL THEN 'verimx7 erişimi verilmemiş (kurucuysa gerekmez)'
	            ELSE 'girebilir' END AS durum
	FROM synchub.employees e
	LEFT JOIN public.users u ON u.email = e.eposta::citext
	LEFT JOIN public.verimx7_access a ON a.user_id = u.id
	WHERE e.aktif ORDER BY 2, 1"
}

kaldir() {
	step "Geri alma"
	[ -f "$KOK/docker-compose.yml" ] && compose down || true
	rm -f "$EK/synchub.caddy" "$EK/synchub-device-ca.pem"
	caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 && systemctl reload caddy
	bash "$HERE/veritabani.sh" kaldir
	docker volume rm -f synchub_rustfsdata synchub_denemecrm >/dev/null 2>&1 || true
	for k in OIDC_SYNCHUB_CLIENT_ID OIDC_SYNCHUB_CLIENT_SECRET OIDC_SYNCHUB_REDIRECT_URIS; do sed -i "/^$k=/d" "$API_ENV"; done
	[ -z "$(env_get "$API_ENV" GTTS_WEBHOOK_URL)" ] || env_set "$API_ENV" GTTS_WEBHOOK_URL "https://$ESKI_ALAN"
	systemctl restart ekyptr-api
	ok "SyncHUB bu sunucudan kaldırıldı; EKYP verisine dokunulmadı"
}

case "${1:-}" in
denetle | veri | ac | esles | kaldir) "$1" ;;
*) sed -n '2,11p' "$0"; exit 2 ;;
esac
