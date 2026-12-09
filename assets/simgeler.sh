#!/usr/bin/env bash
# Logo dosyalarından ajanın simgelerini üretir (ImageMagick 7 + librsvg). Logo değişince çalıştırın:
#   assets/simgeler.sh
# Kaynaklar: assets/logo.svg (tam logo; logo.jpeg ondan üretilir), assets/isaret.svg (işaret, saydam),
# assets/simge.svg (koyu zeminli uygulama simgesi), assets/isaret-tepsi*.svg (tepsi için kalın çizgili işaret).
# Çıktılar: ajan pencereleri ve tepsisi, Linux paketi, deneme paneli (tools/deneme-panel/src/assets).
set -euo pipefail
cd "$(dirname "$0")/.."
ui=agent/crates/gtts-ui
tray=agent/crates/gtts-tray/icons
mkdir -p "$tray"
svg() { magick -background none -density "$3" "$1" -resize "$2x$2" "PNG32:$4"; }

# Tam logo (işaret ve SyncHUB yazısı): aşağıdaki küçük kopyaların kaynağı.
magick -density 96 assets/logo.svg -resize 1024x1024 -strip -quality 92 assets/logo.jpeg

# Pencere ve uygulama simgeleri (Tauri).
svg assets/simge.svg 32 300 "$ui/icons/32x32.png"
svg assets/simge.svg 128 300 "$ui/icons/128x128.png"
svg assets/simge.svg 512 600 "$ui/icons/icon.png"
magick -background none -density 600 assets/simge.svg -define icon:auto-resize=256,64,48,32,24,16 "$ui/icons/icon.ico"
svg assets/isaret-tepsi.svg 64 300 "$ui/icons/tray.png"
svg assets/isaret-tepsi-gri.svg 64 300 "$ui/icons/tray-gri.png"

# Linux paketinde uygulama menüsü simgesi (/usr/share/icons/hicolor/scalable/apps/gtts.svg).
cp assets/simge.svg agent/packaging/linux/gtts.svg

# Pencerelerde: başlıktaki işaret ve "Hakkında"daki tam logo.
cp assets/isaret.svg "$ui/ui/isaret.svg"
magick assets/logo.jpeg -resize 256x256 -strip -quality 90 "$ui/ui/logo.jpg"

# Tepsi simgesi: ham RGBA (tepsi resim çözücü içermez; include_bytes! ile gömülür).
for n in 22 32 48; do
  magick -background none -density 300 assets/isaret-tepsi.svg -resize "${n}x${n}" -depth 8 "RGBA:$tray/isaret-$n.rgba"
  magick -background none -density 300 assets/isaret-tepsi-gri.svg -resize "${n}x${n}" -depth 8 "RGBA:$tray/isaret-gri-$n.rgba"
done

# Deneme paneli (tools/deneme-panel): menü ve giriş ekranındaki işaret, sekme simgesi, tam logo.
panel=tools/deneme-panel/src/assets
mkdir -p "$panel"
cp assets/isaret.svg assets/simge.svg "$panel/"
magick assets/logo.jpeg -resize 512x512 -strip -quality 88 "$panel/logo.jpg"

# Panelin telefona/masaüstüne uygulama olarak kurulması (PWA, public/manifest.webmanifest).
pwa=tools/deneme-panel/public
mkdir -p "$pwa"
svg assets/simge.svg 192 300 "$pwa/simge-192.png"
svg assets/simge.svg 512 600 "$pwa/simge-512.png"
svg assets/simge-maskeli.svg 512 600 "$pwa/simge-maskeli-512.png"
magick -density 300 assets/simge-maskeli.svg -resize 180x180 -background "#19191b" -flatten "PNG24:$pwa/apple-touch-icon.png"
