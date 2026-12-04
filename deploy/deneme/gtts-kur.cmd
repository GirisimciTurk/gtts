@echo off
chcp 65001 >nul
rem GTTS ajanı kurulumu ve cihaz kaydı (deneme ortamı). Çift tıklayın; Windows yönetici onayı ister.
rem Sunucuda deploy/depo/windows/ altına kopyalanırken __ALAN__ gerçek alan adıyla değiştirilir (README → Deneme ortamı).
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -Verb RunAs -FilePath %~f0"
  exit /b
)
set ALAN=__ALAN__
set MSI=%TEMP%\gtts-agent.msi
echo GTTS ajanı indiriliyor...
curl.exe -fL --retry 3 -o "%MSI%" "https://%ALAN%/depo/windows/gtts-agent.msi"
if errorlevel 1 (
  echo İndirilemedi. İnternet bağlantınızı kontrol edin.
  pause
  exit /b 1
)
echo Kuruluyor...
msiexec /i "%MSI%" /passive SERVER_URL=https://%ALAN%/api/v1 CRM_ISSUER=https://%ALAN%/deneme-crm
if errorlevel 1 (
  echo Kurulum tamamlanamadı: msiexec hata kodu %errorlevel%
  pause
  exit /b 1
)
echo.
echo Cihaz kaydı: aşağıdaki adresi açıp kodu girin, şirket e-postanız ve şifrenizle onaylayın.
"%ProgramFiles%\GTTS\gtts-agent.exe" register --sahiplik SIRKET
echo.
pause
