#!/bin/sh
# CI: ajan çalışma alanının sürümünü derleme numaralı sürümle değiştirir (0.1.0 → 0.1.<çalışma no>).
# Bütün paketler (MSI, deb, pacman) ve ajanın sunucuya bildirdiği sürüm buradan gelir; numara her
# derlemede büyüdüğü için apt, pacman ve Windows otomatik güncellemesi yeni paketi tanır.
#   agent/packaging/surum-ayarla.sh 0.1.123
set -eu
surum="${1:?sürüm verilmeli}"
case "$surum" in
    *[!0-9.]* | .* | *. | *..*) echo "geçersiz sürüm: $surum" >&2; exit 1 ;;
esac
toml="$(dirname "$0")/../Cargo.toml"
# Satır sonu CRLF olabilir (Windows'ta checkout): satırın geri kalanına dokunulmaz.
sed -i "s/^version = \"[0-9.]*\"/version = \"$surum\"/" "$toml"
grep -q "^version = \"$surum\"" "$toml" || { echo "sürüm yazılamadı: $toml" >&2; exit 1; }
echo "ajan sürümü: $surum"
