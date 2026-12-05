@echo off
chcp 65001 >nul
rem GTTS ajanı kurulumu (deneme ortamı). Çift tıklayın; Windows yönetici onayı ister. Şirketin imza
rem sertifikasını ekler, paketi indirip denetler ve kurar: depo/windows/kur.ps1'i çalıştırır.
rem Cihaz kaydını servis başlatır, tepsi giriş sayfasını açar.
rem Sunucuda deploy/depo/windows/ altına kopyalanırken __ALAN__ gerçek alan adıyla değiştirilir (README → Deneme ortamı).
rem Kurulum yalnızca yönetici yetkisiyle yapılır: değilse dosya yönetici onayıyla (UAC) yeniden açılır.
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "try { Start-Process -Verb RunAs -FilePath '%~f0' -ErrorAction Stop } catch { exit 1 }"
  if errorlevel 1 (
    echo.
    echo GTTS kurulumu yönetici yetkisi ister ve onay verilmedi; kurulum yapılmadı.
    echo Dosyaya sağ tıklayıp "Yönetici olarak çalıştır"ı seçin ya da BT birimine başvurun.
    echo.
    pause
  )
  exit /b
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Console]::OutputEncoding = [Text.Encoding]::UTF8; irm https://__ALAN__/depo/windows/kur.ps1 | iex"
echo.
echo Birkaç saniye içinde tarayıcıda GTTS giriş sayfası açılır: şirket e-postanız ve şifrenizle
echo giriş yapın. Açılmazsa saatin yanındaki GTTS simgesine sağ tıklayıp "Bu bilgisayarı kaydet"i seçin.
echo.
pause
