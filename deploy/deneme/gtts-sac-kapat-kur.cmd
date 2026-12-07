@echo off
chcp 65001 >nul
rem GTTS denemesi: Akıllı Uygulama Denetimi'ni kapatır, sonra GTTS'i kurar. Çift tıklayın; Windows
rem yönetici onayı ister. Kapatmadan önce EVET yazmanız istenir. Aşağıdaki PowerShell bölümü çalıştırılır.
rem Yalnızca deneme içindir: GTTS'in kendi imzalı paketini Akıllı Uygulama Denetimi engeller (msiexec 1603,
rem olay günlüğünde "Uygulama Denetimi ilkesi bu dosyayı engelledi"). Kalıcı çözüm tanınmış kod imzalama sertifikasıdır.
rem Sunucuda deploy/depo/windows/ altına kopyalanırken __ALAN__ gerçek alan adıyla değiştirilir (README → Deneme ortamı).
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -Verb RunAs -FilePath '%~f0'"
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
Write-Host "Akıllı Uygulama Denetimi: $durum (kayıt defteri: $deger)"
if ($durum -ne "Off" -or $deger -ne 0) {
    if ((Read-Host "Kapatılsın mı? Kapatmak için EVET yazın") -cne "EVET") {
        Write-Host "Vazgeçildi; hiçbir şey değişmedi."
        return
    }
    reg.exe add "HKLM\SYSTEM\CurrentControlSet\Control\CI\Policy" /v VerifiedAndReputablePolicyState /t REG_DWORD /d 0 /f | Out-Null
    $ci = Join-Path $env:SystemRoot "System32\CiTool.exe"
    if (Test-Path $ci) { & $ci --refresh --json | Out-Null }
    Start-Sleep 3
    Write-Host "Yeni durum: $((Get-MpComputerStatus).SmartAppControlState)"
}
try {
    irm https://__ALAN__/depo/windows/kur.ps1 | iex
} catch {
    Write-Host $_ -ForegroundColor Red
    Write-Host "Kurulum yine başarısız olduysa bilgisayarı yeniden başlatıp bu dosyayı bir kez daha çalıştırın." -ForegroundColor Yellow
}
