@echo off
chcp 65001 >nul
rem SyncHUB ajanı kurulumu (deneme ortamı). Çift tıklayın; Windows yönetici onayı ister. Şirketin imza
rem sertifikasını ekler, paketi indirip denetler ve kurar: depo/windows/kur.ps1'i çalıştırır.
rem Cihaz kaydını servis başlatır, tepsi giriş sayfasını açar.
rem Sunucuda deploy/depo/windows/ altına kopyalanırken __ALAN__ gerçek alan adıyla değiştirilir (README → Deneme ortamı).
rem Kurulum yalnızca yönetici yetkisiyle yapılır: değilse dosya yönetici onayıyla (UAC) yeniden açılır.
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "try { Start-Process -Verb RunAs -FilePath '%~f0' -ErrorAction Stop } catch { exit 1 }"
  if errorlevel 1 (
    echo.
    echo SyncHUB kurulumu yönetici yetkisi ister ve onay verilmedi; kurulum yapılmadı.
    echo Dosyaya sağ tıklayıp "Yönetici olarak çalıştır"ı seçin ya da sistem yöneticinize başvurun.
    echo.
    pause
  )
  exit /b
)
rem kur.ps1 hatayı kendisi açıklar ve $GTTS_KURULUM_HATASI'nı işaretler; betik indirilemezse PowerShell 1 döner.
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Console]::OutputEncoding = [Text.Encoding]::UTF8; irm https://__ALAN__/depo/windows/kur.ps1 | iex; if ($global:GTTS_KURULUM_HATASI) { exit 1 }"
if errorlevel 1 (
  echo.
  echo Kurulum tamamlanamadı; nedeni yukarıda yazıyor. Sorun sürerse bu pencerenin ekran
  echo görüntüsünü sistem yöneticinize gönderin.
  echo.
  pause
  exit /b 1
)
echo.
echo Bu bilgisayar henüz kayıtlı değilse birkaç saniye içinde tarayıcıda SyncHUB giriş sayfası açılır:
echo şirket e-postanız ve şifrenizle giriş yapın. Açılmazsa saatin yanındaki SyncHUB simgesine sağ
echo tıklayıp "Bu bilgisayarı kaydet"i seçin.
echo.
pause
