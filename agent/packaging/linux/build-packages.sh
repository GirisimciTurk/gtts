#!/usr/bin/env bash
# SyncHUB ajanı Linux paketleri: Ubuntu (.deb) ve CachyOS/Arch (.pkg.tar.zst).
#
#   agent/packaging/linux/build-packages.sh [çıktı-klasörü]
#
# Sürüm derlemesini yapar, sonra iki paketi üretir. .deb için dpkg-deb varsa onu, yoksa ar + tar
# kullanır (Arch'ta da üretilebilsin). Pacman paketi için makepkg gerekir (yoksa atlanır).
# GTTS_BIN verilirse derleme yapılmaz, ikililer oradan alınır (CI'da Ubuntu'da derlenip Arch kabında
# paketlenir). Paketler imzasızdır; imza depo üretilirken atılır (build-repo.sh).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
agent="$(cd "$here/../.." && pwd)"
out="$(mkdir -p "${1:-$agent/target/paketler}" && cd "${1:-$agent/target/paketler}" && pwd)"
version="$(sed -n 's/^version = "\(.*\)"/\1/p' "$agent/Cargo.toml" | head -1)"
arch_deb=amd64

if [ -n "${GTTS_BIN:-}" ]; then
    bin="$(cd "$GTTS_BIN" && pwd)"
    echo "==> ikililer: $bin ($version)"
else
    echo "==> sürüm derlemesi ($version)"
    cargo build --manifest-path "$agent/Cargo.toml" --release -p gtts-agent -p gtts-tray -p gtts-ui
    bin="$agent/target/release"
fi

# ───────────── .deb ─────────────
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
root="$stage/root"
install -Dm755 "$bin/gtts-agent" "$root/usr/bin/gtts-agent"
install -Dm755 "$bin/gtts-tray" "$root/usr/bin/gtts-tray"
install -Dm755 "$bin/gtts-ui" "$root/usr/bin/gtts-ui"
install -Dm644 "$here/gtts-agent.service" "$root/usr/lib/systemd/system/gtts-agent.service"
install -Dm644 "$here/gtts-tray.service" "$root/usr/lib/systemd/user/gtts-tray.service"
install -Dm644 "$here/gtts-tray-autostart.desktop" "$root/etc/xdg/autostart/gtts-tray.desktop"
install -Dm644 "$here/gtts.desktop" "$root/usr/share/applications/gtts.desktop"
install -Dm644 "$here/gtts.svg" "$root/usr/share/icons/hicolor/scalable/apps/gtts.svg"
install -Dm644 "$here/agent.env.example" "$root/etc/gtts-agent/agent.env"

ctrl="$stage/control"
mkdir -p "$ctrl"
installed_kb="$(du -sk "$root" | cut -f1)"
cat > "$ctrl/control" <<EOF
Package: gtts-agent
Version: $version
Architecture: $arch_deb
Maintainer: SyncHUB <gtts@localhost>
Installed-Size: $installed_kb
Depends: libc6, systemd, libwebkit2gtk-4.1-0, libgtk-3-0
Section: utils
Priority: optional
Description: SyncHUB çalışma süresi ajanı
 Sistem servisi (oturum, kilit ve uyku olayları), tepsi uygulaması (boşta algılama)
 ve pencereler (mola, sabah planı, akşam raporu).
EOF
printf '%s\n' /etc/gtts-agent/agent.env /etc/xdg/autostart/gtts-tray.desktop > "$ctrl/conffiles"
install -m755 "$here/deb/postinst" "$here/deb/prerm" "$here/deb/postrm" "$ctrl/"

deb="$out/gtts-agent_${version}_${arch_deb}.deb"
if command -v dpkg-deb >/dev/null; then
    cp -r "$ctrl" "$root/DEBIAN"
    dpkg-deb --root-owner-group --build "$root" "$deb" >/dev/null
    rm -rf "$root/DEBIAN"
else
    # .deb = ar arşivi: debian-binary, control.tar.gz, data.tar.gz (bu sırayla).
    printf '2.0\n' > "$stage/debian-binary"
    tar --owner=0 --group=0 -czf "$stage/control.tar.gz" -C "$ctrl" .
    tar --owner=0 --group=0 -czf "$stage/data.tar.gz" -C "$root" .
    rm -f "$deb"
    (cd "$stage" && ar rc "$deb" debian-binary control.tar.gz data.tar.gz)
fi
echo "==> $deb"

# ───────────── pacman ─────────────
if command -v makepkg >/dev/null; then
    build="$(mktemp -d)"
    cp "$here/arch/PKGBUILD" "$here/arch/gtts-agent.install" "$build/"
    mkdir -p "$build/linux-dosyalari"
    cp "$here/gtts-agent.service" "$here/gtts-tray.service" "$here/gtts-tray-autostart.desktop" "$here/gtts.desktop" "$here/gtts.svg" \
        "$here/agent.env.example" "$build/linux-dosyalari/"
    sed -i "s/^pkgver=.*/pkgver=$version/; s|local linux=\"\$startdir/..\"|local linux=\"\$startdir/linux-dosyalari\"|" "$build/PKGBUILD"
    (cd "$build" && GTTS_BIN="$bin" PKGDEST="$out" makepkg -f --nodeps >/dev/null)
    rm -rf "$build"
    echo "==> $(ls "$out"/gtts-agent-"$version"-*.pkg.tar.* | head -1)"
else
    echo "==> makepkg yok; pacman paketi atlandı"
fi
