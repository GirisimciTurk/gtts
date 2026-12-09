#!/usr/bin/env bash
# Paket deposu denemesi: temiz bir kapta (root) çalışır, apt ya da pacman olanı dener.
#
#   docker run --rm -v "$PWD/depo:/depo:ro" -v "$PWD/agent/packaging/linux:/b:ro" ubuntu:24.04 /b/test-repo.sh /depo
#   docker run --rm -v "$PWD/depo:/depo:ro" -v "$PWD/agent/packaging/linux:/b:ro" archlinux /b/test-repo.sh /depo
#
# İmzalı depo kabul edilir ve paket kurulur; bilinmeyen anahtar, bozulmuş dizin ve imzasız
# veritabanı reddedilir. Kapta systemd çalışmadığı için kurulum betiklerinin systemctl hataları
# beklenir; kurulum yine de tamamlanmalıdır.
set -euo pipefail
depo="$(cd "${1:?depo klasörü}" && pwd)"

ok() { echo "  ok  $*"; }
fail() { echo "BAŞARISIZ: $*" >&2; exit 1; }

if command -v apt-get >/dev/null; then
    export DEBIAN_FRONTEND=noninteractive
    keyring=/usr/share/keyrings/gtts-archive-keyring.gpg
    install -m644 "$depo/gtts-archive-keyring.gpg" "$keyring"
    # Yalnızca SyncHUB deposunu güncelle (dağıtımın depolarına gitmeden).
    aptopts() { echo -o "Dir::Etc::sourcelist=$1" -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0; }
    # shellcheck disable=SC2046
    only() { apt-get $(aptopts "$1") "${@:2}"; }

    echo "1. İmzalı depo"
    echo "deb [signed-by=$keyring] file:$depo/apt stable main" > /tmp/gtts.list
    only /tmp/gtts.list update -q >/tmp/apt.log 2>&1 || { cat /tmp/apt.log; fail "imzalı depo okunamadı"; }
    grep -q "NO_PUBKEY\|not signed\|imzalı değil" /tmp/apt.log && { cat /tmp/apt.log; fail "imza uyarısı"; }
    ok "apt-get update"
    # shellcheck disable=SC2046
    cand="$(apt-cache $(aptopts /tmp/gtts.list) policy gtts-agent | sed -n 's/^ *Candidate: //p')"
    [ -n "$cand" ] && [ "$cand" != "(none)" ] || fail "gtts-agent depoda yok"
    ok "gtts-agent $cand"

    echo "2. Bilinmeyen anahtar reddedilir (apt eski dizinde kalır; --error-on=any ile hata)"
    other=/usr/share/keyrings/ubuntu-archive-keyring.gpg
    [ -f "$other" ] || other=/usr/share/keyrings/debian-archive-keyring.gpg
    echo "deb [signed-by=$other] file:$depo/apt stable main" > /tmp/yabanci.list
    if only /tmp/yabanci.list update -q --error-on=any >/tmp/apt.log 2>&1; then cat /tmp/apt.log; fail "başka anahtarla doğrulandı"; fi
    grep -q "NO_PUBKEY" /tmp/apt.log || { cat /tmp/apt.log; fail "NO_PUBKEY beklenirdi"; }
    ok "NO_PUBKEY"

    echo "3. İmzadan sonra değişen paket dizini reddedilir"
    rm -rf /tmp/bozuk && cp -r "$depo" /tmp/bozuk
    sed -i 's/^Version: .*/Version: 99.0.0/' /tmp/bozuk/apt/dists/stable/main/binary-amd64/Packages
    gzip -9nkf /tmp/bozuk/apt/dists/stable/main/binary-amd64/Packages
    echo "deb [signed-by=$keyring] file:/tmp/bozuk/apt stable main" > /tmp/bozuk.list
    if only /tmp/bozuk.list update -q --error-on=any >/tmp/apt.log 2>&1; then cat /tmp/apt.log; fail "bozuk dizin kabul edildi"; fi
    grep -qi "hash sum mismatch\|Hash Sum\|File has unexpected size" /tmp/apt.log || { cat /tmp/apt.log; fail "özet hatası beklenirdi"; }
    ok "özet uyuşmazlığı"

    echo "4. Kurulum"
    cp /tmp/gtts.list /etc/apt/sources.list.d/gtts.list
    apt-get update -q >/dev/null
    apt-get install -y -q --no-install-recommends gtts-agent >/tmp/apt.log 2>&1 || { cat /tmp/apt.log; fail "kurulum"; }
    dpkg -s gtts-agent | grep -q "^Status: install ok installed" || fail "paket kurulu görünmüyor"
    for f in /usr/bin/gtts-agent /usr/bin/gtts-tray /usr/bin/gtts-ui /usr/lib/systemd/system/gtts-agent.service /etc/gtts-agent/agent.env; do
        [ -e "$f" ] || fail "$f yok"
    done
    gtts-agent --help >/dev/null || fail "gtts-agent çalışmadı"
    ok "gtts-agent kuruldu ve çalışıyor"

elif command -v pacman >/dev/null; then
    fpr="$(gpg --batch --with-colons --show-keys "$depo/gtts.asc" | awk -F: '/^fpr/ { print $10; exit }')"
    pacman-key --init >/dev/null 2>&1
    pacman-key --add "$depo/gtts.asc" >/dev/null 2>&1
    pacman-key --lsign-key "$fpr" >/dev/null 2>&1
    conf() {
        cat <<EOF
[options]
Architecture = auto
SigLevel = Required DatabaseRequired
[gtts]
Server = file://$1/pacman/\$arch
EOF
    }

    echo "1. İmzalı veritabanı"
    conf "$depo" > /tmp/gtts.conf
    pacman --config /tmp/gtts.conf -Sy --noconfirm >/tmp/pac.log 2>&1 || { cat /tmp/pac.log; fail "imzalı depo okunamadı"; }
    ok "pacman -Sy"
    ver="$(pacman --config /tmp/gtts.conf -Si gtts-agent | sed -n 's/^Version *: //p')"
    [ -n "$ver" ] || fail "gtts-agent depoda yok"
    ok "gtts-agent $ver"

    echo "2. Bozulmuş veritabanı reddedilir"
    rm -rf /tmp/bozuk && cp -r "$depo" /tmp/bozuk
    printf 'x' >> /tmp/bozuk/pacman/x86_64/gtts.db
    conf /tmp/bozuk > /tmp/bozuk.conf
    if pacman --config /tmp/bozuk.conf -Syy --noconfirm >/tmp/pac.log 2>&1; then cat /tmp/pac.log; fail "bozuk veritabanı kabul edildi"; fi
    grep -qi "signature\|imza" /tmp/pac.log || { cat /tmp/pac.log; fail "imza hatası beklenirdi"; }
    ok "imza hatası"

    echo "3. İmzasız veritabanı reddedilir"
    rm -rf /tmp/bozuk && cp -r "$depo" /tmp/bozuk
    rm -f /tmp/bozuk/pacman/x86_64/gtts.db.sig
    if pacman --config /tmp/bozuk.conf -Syy --noconfirm >/tmp/pac.log 2>&1; then cat /tmp/pac.log; fail "imzasız veritabanı kabul edildi"; fi
    ok "imzasız veritabanı"

    echo "4. Başka anahtarla imzalanmış depo reddedilir (paket de, veritabanı da yabancı anahtarla)"
    rm -rf /tmp/bozuk && cp -r "$depo" /tmp/bozuk
    export GNUPGHOME=/tmp/yabanci-gpg
    mkdir -p -m700 "$GNUPGHOME"
    gpg --batch --passphrase '' --quick-gen-key "Yabanci <yabanci@example.invalid>" ed25519 sign never >/dev/null 2>&1
    x=/tmp/bozuk/pacman/x86_64
    for pkg in "$x"/*.pkg.tar.zst; do gpg --batch --yes --detach-sign --no-armor -o "$pkg.sig" "$pkg"; done
    rm -f "$x/gtts.db" "$x/gtts.db.sig"
    repo-add --quiet "$x/gtts.db.tar.gz" "$x"/*.pkg.tar.zst >/dev/null 2>&1
    rm -f "$x/gtts.db" && cp "$x/gtts.db.tar.gz" "$x/gtts.db"
    gpg --batch --yes --detach-sign --no-armor -o "$x/gtts.db.sig" "$x/gtts.db"
    unset GNUPGHOME
    if pacman --config /tmp/bozuk.conf -Syy --noconfirm >/tmp/pac.log 2>&1; then cat /tmp/pac.log; fail "yabancı anahtar kabul edildi"; fi
    ok "yabancı anahtar"

    echo "5. Kurulum (bağımlılıklar denetlenmeden; imza denetlenir)"
    pacman --config /tmp/gtts.conf -Syy --noconfirm >/dev/null 2>&1
    pacman --config /tmp/gtts.conf -Sdd --noconfirm gtts-agent >/tmp/pac.log 2>&1 || { cat /tmp/pac.log; fail "kurulum"; }
    for f in /usr/bin/gtts-agent /usr/bin/gtts-tray /usr/bin/gtts-ui /usr/lib/systemd/system/gtts-agent.service /etc/gtts-agent/agent.env; do
        [ -e "$f" ] || fail "$f yok"
    done
    ok "gtts-agent kuruldu"
else
    fail "apt-get ya da pacman yok"
fi
echo "Depo denemesi tamam."
