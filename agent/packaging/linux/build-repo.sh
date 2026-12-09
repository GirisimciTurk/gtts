#!/usr/bin/env bash
# SyncHUB paket deposu: imzalı apt (Ubuntu) ve pacman (CachyOS/Arch) deposu.
#
#   GTTS_REPO_KEY=<parmak izi> agent/packaging/linux/build-repo.sh <paket-klasörü> <depo-klasörü>
#
# <paket-klasörü>'ndeki .deb ve .pkg.tar.zst dosyalarını depoya ekler; depo klasörü varsa eski
# sürümler korunur (apt dizini havuzdaki bütün paketlerden yeniden yazılır, pacman veritabanında
# paket başına en yeni sürüm kalır). İmza anahtarı gpg anahtarlığında olmalıdır; parolalıysa
# GTTS_REPO_KEY_PASSFILE parolayı içeren dosyayı gösterir.
#
# Çıktı:
#   gtts.asc, gtts-archive-keyring.gpg   açık anahtar (pacman-key için ASCII, apt signed-by için ikili)
#   apt/dists/stable/{Release,InRelease,Release.gpg}, apt/dists/stable/main/binary-amd64/Packages(.gz)
#   apt/pool/main/*.deb
#   pacman/x86_64/gtts.{db,files}(.sig), *.pkg.tar.zst(.sig)
#
# apt'de imza deponun Release dosyasındadır (paketlerin özetleri oradan zincirlenir); pacman'da hem
# veritabanı hem her paket ayrıca imzalanır. Pacman veritabanı için repo-add gerekir (Arch).
set -euo pipefail

src="${1:?paket klasörü}"
repo="${2:?depo klasörü}"
key="${GTTS_REPO_KEY:?GTTS_REPO_KEY: imza anahtarının parmak izi}"
mkdir -p "$repo"
src="$(cd "$src" && pwd)"
repo="$(cd "$repo" && pwd)"

gpg_sign=(gpg --batch --yes --local-user "$key" --digest-algo SHA512)
if [ -n "${GTTS_REPO_KEY_PASSFILE:-}" ]; then
    gpg_sign+=(--pinentry-mode loopback --passphrase-file "$GTTS_REPO_KEY_PASSFILE")
fi
gpg --batch --list-secret-keys "$key" >/dev/null 2>&1 || { echo "gizli anahtar yok: $key" >&2; exit 1; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "==> açık anahtar"
gpg --batch --yes --armor --export "$key" > "$repo/gtts.asc"
gpg --batch --yes --export "$key" > "$repo/gtts-archive-keyring.gpg"

# ───────────── apt ─────────────
shopt -s nullglob
debs=("$src"/*.deb)
if [ ${#debs[@]} -gt 0 ] || [ -d "$repo/apt/pool" ]; then
    pool="$repo/apt/pool/main"
    dist="$repo/apt/dists/stable"
    bdir="$dist/main/binary-amd64"
    mkdir -p "$pool" "$bdir"
    for d in "${debs[@]}"; do cp -f "$d" "$pool/"; done

    : > "$bdir/Packages"
    for d in "$pool"/*.deb; do
        # control.tar.{gz,xz,zst}: GNU tar sıkıştırmayı dosyanın imzasından tanır.
        member="$(ar t "$d" | grep '^control\.tar')"
        rm -rf "$tmp/ctl" && mkdir -p "$tmp/ctl"
        ar p "$d" "$member" > "$tmp/ctl.tar"
        tar -xf "$tmp/ctl.tar" -C "$tmp/ctl"
        {
            sed -e '/^[[:space:]]*$/d' "$tmp/ctl/control"
            echo "Filename: pool/main/$(basename "$d")"
            echo "Size: $(stat -c %s "$d")"
            echo "MD5sum: $(md5sum "$d" | cut -d' ' -f1)"
            echo "SHA1: $(sha1sum "$d" | cut -d' ' -f1)"
            echo "SHA256: $(sha256sum "$d" | cut -d' ' -f1)"
            echo
        } >> "$bdir/Packages"
    done
    gzip -9nkf "$bdir/Packages"

    {
        echo "Origin: GTTS"
        echo "Label: GTTS"
        echo "Suite: stable"
        echo "Codename: stable"
        echo "Date: $(LC_ALL=C date -Ru)"
        echo "Architectures: amd64"
        echo "Components: main"
        echo "Description: SyncHUB ajan paketleri"
        for algo in MD5Sum:md5sum SHA1:sha1sum SHA256:sha256sum; do
            echo "${algo%%:*}:"
            for f in main/binary-amd64/Packages main/binary-amd64/Packages.gz; do
                printf ' %s %s %s\n' "$("${algo#*:}" "$dist/$f" | cut -d' ' -f1)" "$(stat -c %s "$dist/$f")" "$f"
            done
        done
    } > "$dist/Release"
    "${gpg_sign[@]}" --clearsign -o "$dist/InRelease" "$dist/Release"
    "${gpg_sign[@]}" --armor --detach-sign -o "$dist/Release.gpg" "$dist/Release"
    echo "==> apt: $(grep -c '^Package:' "$bdir/Packages") paket ($dist)"
fi

# ───────────── pacman ─────────────
pkgs=("$src"/*.pkg.tar.zst)
if [ ${#pkgs[@]} -gt 0 ]; then
    command -v repo-add >/dev/null || { echo "repo-add yok (pacman-contrib değil, pacman paketiyle gelir)" >&2; exit 1; }
    pdir="$repo/pacman/x86_64"
    mkdir -p "$pdir"
    added=()
    for p in "${pkgs[@]}"; do
        cp -f "$p" "$pdir/"
        "${gpg_sign[@]}" --detach-sign --no-armor -o "$pdir/$(basename "$p").sig" "$pdir/$(basename "$p")"
        added+=("$pdir/$(basename "$p")")
    done
    # repo-add .sig dosyasını veritabanına gömer (PGPSIG) ve --verify ile imzayı denetler. Veritabanını
    # kendimiz imzalarız: repo-add --sign parola dosyasını desteklemez.
    rm -f "$pdir"/gtts.db "$pdir"/gtts.files "$pdir"/gtts.db.sig "$pdir"/gtts.files.sig
    repo-add --quiet --verify --remove "$pdir/gtts.db.tar.gz" "${added[@]}"
    rm -f "$pdir"/*.old "$pdir"/*.old.sig
    for db in gtts.db gtts.files; do
        "${gpg_sign[@]}" --detach-sign --no-armor -o "$pdir/$db.tar.gz.sig" "$pdir/$db.tar.gz"
        # repo-add bağlantı (symlink) kurar; arşivlerde ve nesne depolarında kaybolmasın diye kopya.
        rm -f "$pdir/$db" "$pdir/$db.sig"
        cp "$pdir/$db.tar.gz" "$pdir/$db"
        cp "$pdir/$db.tar.gz.sig" "$pdir/$db.sig"
    done
    echo "==> pacman: ${#added[@]} paket eklendi ($pdir)"
fi

echo "==> depo: $repo (anahtar $key)"
