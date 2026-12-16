#!/usr/bin/env bash
# SyncHUB on the EKYP server — runs there as ROOT, from /opt/synchub/kur (tasi.sh copies it and calls the steps).
#
#   kur.sh denetle   changes nothing: is the server ready for the move?
#   kur.sh docker    the same check without Docker, then switches the system Docker on
#   kur.sh veri      secrets and data (database, attachments, gateway) from /opt/synchub/gelen
#   kur.sh ac        EKYP sign-in client, services, Caddy; waits until healthy
#   kur.sh esles     changes nothing: which SyncHUB people can sign in with an EKYP account
#   kur.sh guncelle SURUM           new images (already loaded): restarts SyncHUB, puts the old version back if it fails
#   kur.sh yonetim                  asks which SyncHUB account is the top administrator and its EKYP e-mail; that
#                                   account opens only from the EKYP admin panel and cannot connect a computer
#   kur.sh calisanlar               asks for the EKYP e-mail of every employee who has no EKYP account yet
#   kur.sh herkese ac|kapat         SyncHUB for every EKYP account (EKYP and SyncHUB settings together)
#   kur.sh kaldir    undo of an unfinished move: services, data and site are removed (EKYP stays as it was);
#                    after a finished move it deletes live data and therefore wants --veriyi-sil
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KOK=/opt/synchub
APP=/opt/ekyptr-backend
API_ENV=$APP/.env
DOMAIN=synchub.ekyp.tr
EK=/etc/caddy/ek
ESKI_IP=${ESKI_IP:-179.67.227.16}
ESKI_ALAN=${ESKI_ALAN:-179-67-227-16.sslip.io}
PORTS="8790 8791"
RUNNER=gh-runner # runs CI jobs on this server; must never reach the system Docker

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
gtts_psql() { compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U gtts_owner -d gtts "$@"; }

denetle() {
	local hata=0 bos
	kontrol() { if eval "$2" >/dev/null 2>&1; then ok "$1"; else printf '  ✗ %s\n' "$1 — $3"; hata=1; fi; }
	kontrol "docker compose" "docker compose version" "kurulu değil: apt install docker-compose-v2"
	if [ "${1:-}" != dockersiz ]; then
		kontrol "Docker servisi çalışıyor" "docker info" "kapalı: kur.sh docker"
		kontrol "SyncHUB verisi henüz yok" "[ -z \"\$(docker volume ls -q -f name=^synchub_)\" ]" "yarım kalmış taşıma: kur.sh kaldir"
	fi
	kontrol "CI kullanıcısı ($RUNNER) docker grubunda değil" "! id -nG $RUNNER 2>/dev/null | tr ' ' '\n' | grep -qx docker" "gruptan çıkarılmalı (gpasswd -d $RUNNER docker): sistem Docker'ına ulaşan root olur"
	kontrol "verimx7 yeni yerinde" "[ -s /opt/verimx7/ekyp/index.html ]" "önce install-verimx7.sh çalıştırılmalı (yeni Caddyfile o klasörü sunar)"
	kontrol "EKYP API'si SyncHUB'ı tek giriş istemcisi olarak tanıyor" "grep -q OIDC_SYNCHUB_CLIENT_ID $APP/ekyptr-api" "backend'in yeni sürümü önce yayına alınmalı"
	kontrol "EKYP tek giriş sağlayıcısı açık" "[ -n \"\$(env_get $API_ENV OIDC_ISSUER)\" ]" "install-verimx7.sh çalıştırılmamış"
	kontrol "EKYP Caddyfile'ı $EK parçalarını okuyor" "grep -q '^import $EK/' $APP/Caddyfile" "backend'in yeni sürümü önce yayına alınmalı"
	kontrol "$DOMAIN bu sunucuyu gösteriyor" "getent ahostsv4 $DOMAIN | awk '{print \$1}' | grep -qxF \"\$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')\"" "DNS A kaydı eklenmeli"
	kontrol "Caddy cihaz sertifikasını denetleyebiliyor" "caddy list-modules | grep -x tls.ca_pool.source.file" "Caddy 2.8 ya da yenisi gerekir"
	for p in $PORTS; do kontrol "$p portu boş" "! ss -Hltn 'sport = :$p' | grep -q ." "başka bir program kullanıyor"; done
	bos=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
	kontrol "kullanılabilir bellek ${bos} MB (en az 2500)" "[ $bos -ge 2500 ]" "ClamAV tek başına ~1,1 GB ister; EKYP aramalarıyla aynı makine"
	kontrol "boş disk en az 8 GB" "[ \$(df -Pm /opt | awk 'NR==2{print \$4}') -ge 8000 ]" "yer açın"
	[ $hata = 0 ] || die "sunucu hazır değil"
	echo "Sunucu hazır."
}

# The system Docker was switched off and masked when the CI runner was set up (EKYP repo,
# deploy/gh-runner/runner-faz1.sh): CI jobs use their own rootless Docker and must not reach one that runs as root.
# That still holds, now by the socket's permissions (root and the empty group docker).
docker_ac() {
	denetle dockersiz
	step "Docker servisi"
	systemctl unmask docker.service docker.socket >/dev/null 2>&1
	systemctl enable --now docker.socket docker.service >/dev/null 2>&1 || die "Docker açılmadı: journalctl -u docker -n 50"
	docker info >/dev/null 2>&1 || die "Docker yanıt vermiyor: journalctl -u docker -n 50"
	if id "$RUNNER" >/dev/null 2>&1 && sudo -u "$RUNNER" env -u DOCKER_HOST docker -H unix:///run/docker.sock version >/dev/null 2>&1; then
		systemctl disable --now docker.service docker.socket; systemctl mask docker.service docker.socket
		die "$RUNNER sistem Docker'ına ulaşabiliyor; Docker yeniden kapatıldı"
	fi
	ok "açık; CI kullanıcısı ulaşamıyor"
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
	for v in pgdata rustfsdata denemecrm; do
		# Labels: Compose then treats the volume as its own.
		docker volume create --label com.docker.compose.project=synchub --label "com.docker.compose.volume=$v" "synchub_$v" >/dev/null
		tar -x --numeric-owner -C "$(docker volume inspect "synchub_$v" --format '{{.Mountpoint}}')" -f "$g/$v.tar"
		ok "$v"
	done
	step "Veritabanı"
	compose up -d --wait postgres
	gtts_psql -At <"$HERE/sayim.sql" >"$g/sayim.yeni"
	[ -s "$g/sayim.yeni" ] || die "veritabanı okunamadı"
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
	esles
}

# SyncHUB's people are copied into a temporary table of EKYP's database; nothing stays there.
esles() {
	step "EKYP hesabıyla girebilecek personel"
	{
		echo "CREATE TEMP TABLE e (ad_soyad text, eposta text);"
		echo "COPY e FROM stdin WITH (FORMAT csv);"
		gtts_psql -q -c "COPY (SELECT ad_soyad, eposta FROM employees WHERE aktif) TO stdout WITH (FORMAT csv)"
		printf '%s\n' '\.'
		cat <<-'SQL'
			SELECT e.ad_soyad AS personel,
			       CASE WHEN e.eposta IS NULL THEN 'SyncHUB''da e-postası yok'
			            WHEN u.id IS NULL THEN 'bu e-postayla EKYP hesabı yok'
			            WHEN NOT u.email_verified THEN 'EKYP e-postası doğrulanmamış'
			            ELSE 'girebilir' END AS durum
			FROM e
			LEFT JOIN users u ON u.email = e.eposta::citext
			ORDER BY 2, 1;
		SQL
	} | (cd / && sudo -u postgres psql -X -q -v ON_ERROR_STOP=1 -d ekyptr)
}

kaldir() {
	[ ! -e "$KOK/tasindi" ] || [ "${1:-}" = --veriyi-sil ] \
		|| die "SyncHUB taşınmış ve bu sunucuda yaşıyor; verisini silmek için: kur.sh kaldir --veriyi-sil"
	step "Geri alma"
	[ ! -f "$KOK/docker-compose.yml" ] || compose down -v || true
	rm -f "$EK/synchub.caddy" "$EK/synchub-device-ca.pem"
	caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 && systemctl reload caddy
	docker volume rm -f synchub_clamavdb synchub_pgdata synchub_rustfsdata synchub_denemecrm >/dev/null 2>&1 || true
	rm -f "$KOK/docker-compose.yml" "$KOK/.env" "$KOK/tasindi"
	[ ! -d "$KOK/gelen" ] || find "$KOK/gelen" -type f ! -name surum -delete # copies of the data and secrets
	for k in OIDC_SYNCHUB_CLIENT_ID OIDC_SYNCHUB_CLIENT_SECRET OIDC_SYNCHUB_REDIRECT_URIS; do sed -i "/^$k=/d" "$API_ENV"; done
	[ -z "$(env_get "$API_ENV" GTTS_WEBHOOK_URL)" ] || env_set "$API_ENV" GTTS_WEBHOOK_URL "https://$ESKI_ALAN"
	systemctl restart ekyptr-api
	ok "SyncHUB bu sunucudan kaldırıldı; EKYP verisine dokunulmadı"
}

saglikli() { # commit or empty
	for _ in $(seq 1 60); do curl -fsS http://127.0.0.1:8790/api/v1/health 2>/dev/null | grep '"durum":"ok"' | grep "\"commit\":\"$1" >/dev/null && break; sleep 2; done
	curl -fsS http://127.0.0.1:8790/api/v1/health | grep '"durum":"ok"' | grep "\"commit\":\"$1" >/dev/null || return 1
	for _ in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:8791/jwks 2>/dev/null && return 0; sleep 1; done
	return 1
}

guncelle() {
	local yeni=${1:?sürüm} eski; eski=$(env_get "$KOK/.env" GTTS_SURUM)
	[ -e "$KOK/tasindi" ] || die "SyncHUB bu sunucuda değil"
	docker image inspect "gtts-server:$yeni" "gtts-deneme-crm:$yeni" >/dev/null 2>&1 || die "imajlar yüklenmemiş: $yeni"
	step "SyncHUB $eski → $yeni"
	cp -a "$KOK/docker-compose.yml" "$KOK/docker-compose.yml.onceki"
	install -m 644 "$HERE/docker-compose.yml" "$KOK/docker-compose.yml"
	env_set "$KOK/.env" GTTS_SURUM "$yeni"
	if compose up -d && saglikli "$yeni"; then ok "çalışıyor"; return; fi
	cp -a "$KOK/docker-compose.yml.onceki" "$KOK/docker-compose.yml"; env_set "$KOK/.env" GTTS_SURUM "$eski"
	compose up -d; saglikli "$eski" || die "eski sürüm de açılmadı: docker logs synchub-server-1"
	die "yeni sürüm açılmadı; eski sürüm ($eski) geri kondu"
}

yonetim() {
	local no eposta durum
	grep -q SYNCHUB_YONETIM_HESAPLARI "$KOK/docker-compose.yml" || die "önce: tasi.sh guncelle"
	step "Yönetim hesabı"
	gtts_psql -c "SELECT crm_personel_id AS no, ad_soyad AS personel FROM employees WHERE aktif AND sirket_id = '00000000-0000-4000-8000-000000000001' ORDER BY ad_soyad" </dev/null
	read -r -p "Yönetim hesabının numarası (no): " no
	[[ $no =~ ^[A-Za-z0-9_-]{1,64}$ ]] || die "numara geçersiz"
	read -r -p "Yönetim paneline girdiğin EKYP hesabının e-postası: " eposta
	eposta=${eposta,,}
	durum=$(cd / && printf '%s\n' "SELECT email_verified FROM users WHERE email = :'e'::citext" | sudo -u postgres psql -X -At -v ON_ERROR_STOP=1 -v "e=$eposta" -d ekyptr)
	[ "$durum" = t ] || die "bu e-postayla doğrulanmış EKYP hesabı yok"
	durum=$(printf '%s\n' "UPDATE employees SET eposta = :'e' WHERE crm_personel_id = :'no' AND aktif AND sirket_id = '00000000-0000-4000-8000-000000000001' RETURNING ad_soyad" \
		| gtts_psql -q -At -v "e=$eposta" -v "no=$no") || die "e-posta yazılamadı (başka bir personelde kayıtlı olabilir)"
	[ -n "$durum" ] || die "bu numarada etkin personel yok"
	env_set "$KOK/.env" SYNCHUB_YONETIM_HESAPLARI "$no"
	compose up -d gateway && saglikli "" || die "ağ geçidi açılmadı: docker logs synchub-gateway-1"
	ok "$durum: yalnız EKYP yönetim panelinden açılır, bilgisayar bağlanamaz"
}

# The display name of the verified EKYP account with this e-mail; empty = there is none.
ekyp_hesabi() {
	(cd / && printf '%s\n' "SELECT coalesce(display_name, '') || ' (@' || username || ')' FROM users WHERE email = :'e'::citext AND email_verified" \
		| sudo -u postgres psql -X -At -v ON_ERROR_STOP=1 -v "e=$1" -d ekyptr)
}

# Whoever signs in with an e-mail SyncHUB does not know gets a new, empty personal space, so the employees' e-mails
# must be right before `herkese ac`.
calisanlar() {
	local yonetim no ad eposta hesap c kalan=0 ev="'00000000-0000-4000-8000-000000000001'" liste
	yonetim=$(env_get "$KOK/.env" SYNCHUB_YONETIM_HESAPLARI)
	[ -n "$yonetim" ] || die "önce: tasi.sh yonetim"
	step "Çalışanların EKYP hesapları (boş geçmek için Enter)"
	liste=$(gtts_psql -At -F $'\t' -c "SELECT crm_personel_id, ad_soyad, coalesce(eposta, '-') FROM employees WHERE aktif AND sirket_id = $ev ORDER BY ad_soyad" </dev/null)
	while IFS=$'\t' read -r -u 3 no ad eposta; do
		[ "$no" != "$yonetim" ] || continue
		hesap=$(ekyp_hesabi "$eposta" </dev/null)
		if [ -n "$hesap" ]; then ok "$ad → $hesap"; continue; fi
		while :; do
			read -r -p "$ad — EKYP e-postası: " eposta
			eposta=${eposta,,}
			[ -n "$eposta" ] || { kalan=$((kalan + 1)); break; }
			hesap=$(ekyp_hesabi "$eposta" </dev/null)
			[ -n "$hesap" ] || { echo "  ✗ bu e-postayla doğrulanmış EKYP hesabı yok"; continue; }
			read -r -p "  $ad = $hesap, doğru mu? (e/h) " c
			[ "$c" = e ] || continue
			if printf '%s\n' "UPDATE employees SET eposta = :'e' WHERE crm_personel_id = :'no' AND aktif AND sirket_id = $ev" \
				| gtts_psql -q -v "e=$eposta" -v "no=$no"; then ok "kaydedildi"; break; fi
			echo "  ✗ yazılamadı; bu e-posta başka bir çalışanda olabilir"
		done
	done 3<<<"$liste"
	[ $kalan = 0 ] && ok "bütün çalışanlar EKYP hesabıyla girebilir" || echo "  ! $kalan çalışan eşleşmedi; aynı komut kaldığı yerden sorar"
}

herkese() {
	local acik
	case "${1:-}" in ac) acik=1 ;; kapat) acik=0 ;; *) die "kur.sh herkese ac|kapat" ;; esac
	grep -q SYNCHUB_YONETIM_HESAPLARI "$KOK/docker-compose.yml" || die "önce: tasi.sh guncelle"
	step "SyncHUB'ı her EKYP hesabına $1"
	env_set "$KOK/.env" SYNCHUB_ACIK_KAYIT $acik
	compose up -d gateway && saglikli "" || die "ağ geçidi açılmadı: docker logs synchub-gateway-1"
	env_set "$API_ENV" OIDC_SYNCHUB_OPEN "$([ $acik = 1 ] && echo true || echo false)"
	systemctl restart ekyptr-api
	for _ in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:8080/healthz 2>/dev/null && break; sleep 1; done
	curl -fsS -o /dev/null http://127.0.0.1:8080/healthz || die "EKYP API açılmadı: journalctl -u ekyptr-api -n 50"
	ok "tamam"
}

case "${1:-}" in
denetle | veri | ac | esles | kaldir | guncelle | yonetim | calisanlar | herkese) "$@" ;;
docker) docker_ac ;;
*) sed -n '2,18p' "$0"; exit 2 ;;
esac
