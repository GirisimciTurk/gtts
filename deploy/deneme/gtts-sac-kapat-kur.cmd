@echo off
chcp 65001 >nul
rem GTTS denemesi: Akıllı Uygulama Denetimi'ni kapatır, sonra GTTS'i kurar. Çift tıklayın; Windows
rem yönetici onayı ister. Kapatmadan önce EVET yazmanız istenir. Aşağıdaki PowerShell bölümü çalıştırılır.
rem Yalnızca deneme içindir: GTTS'in kendi imzalı paketini Akıllı Uygulama Denetimi engeller (msiexec 1603,
rem olay günlüğünde "Uygulama Denetimi ilkesi bu dosyayı engelledi"). Kalıcı çözüm tanınmış kod imzalama sertifikasıdır.
rem Sunucuda deploy/depo/windows/ altına kopyalanırken __ALAN__ gerçek alan adıyla değiştirilir (README → Deneme ortamı).
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "try { Start-Process -Verb RunAs -FilePath '%~f0' -ErrorAction Stop } catch { exit 1 }"
  if errorlevel 1 (
    echo.
    echo Bu işlem yönetici yetkisi ister ve onay verilmedi; hiçbir şey değişmedi.
    echo.
    pause
  )
  exit /b
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Console]::OutputEncoding = [Text.Encoding]::UTF8; iex ((Get-Content -LiteralPath '%~f0' -Raw -Encoding UTF8) -split ('#'+'POWERSHELL'+'#'))[-1]"
echo.
pause
exit /b
#POWERSHELL#
$anahtar = "HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy"
$durum = (Get-MpComputerStatus -ErrorAction SilentlyContinue).SmartAppControlState
$deger = (Get-ItemProperty $anahtar -ErrorAction SilentlyContinue).VerifiedAndReputablePolicyState
$ad = switch ("$durum") { "On" { "açık" } "Eval" { "değerlendirmede" } "Off" { "kapalı" } default { "bilinmiyor" } }
Write-Host "Akıllı Uygulama Denetimi şu an: $ad"
if ($durum -ne "Off" -and $deger -ne 0) {
    Write-Host ""
    Write-Host "Bu adım Windows'un uygulama güvenlik denetimini (Akıllı Uygulama Denetimi) kapatır." -ForegroundColor Yellow
    Write-Host "Bazı Windows sürümlerinde sonradan yeniden açılamaz; yalnızca deneme bilgisayarında kapatın." -ForegroundColor Yellow
    if ((Read-Host "Kapatmak için EVET yazın") -cne "EVET") {
        Write-Host "Vazgeçildi; hiçbir şey değişmedi."
        return
    }
    reg.exe add "HKLM\SYSTEM\CurrentControlSet\Control\CI\Policy" /v VerifiedAndReputablePolicyState /t REG_DWORD /d 0 /f | Out-Null
    $ci = Join-Path $env:SystemRoot "System32\CiTool.exe"
    if (Test-Path $ci) { & $ci --refresh --json | Out-Null }
    Start-Sleep 3
    Write-Host "Akıllı Uygulama Denetimi kapatıldı."
}
try {
    irm https://__ALAN__/depo/windows/kur.ps1 | iex
} catch {
    Write-Host "GTTS kurulum betiği indirilemedi; internet bağlantısını kontrol edip yeniden deneyin." -ForegroundColor Red
}
if ($global:GTTS_KURULUM_HATASI) {
    Write-Host "Kurulum yine başarısız olduysa bilgisayarı yeniden başlatıp bu dosyayı bir kez daha çalıştırın." -ForegroundColor Yellow
}
