# SyncHUB ajanı — MSI'sız geliştirme kurulumu (dağıtım için gtts-agent.msi; bkz. build-msi.ps1).
# Yönetici PowerShell'de, ikililerle aynı klasörde çalıştırın:
#   powershell -ExecutionPolicy Bypass -File install.ps1 -ServerUrl https://gtts.example.com/api/v1 -CrmIssuer https://crm.example.com
param(
    [Parameter(Mandatory)] [string] $ServerUrl,
    [Parameter(Mandatory)] [string] $CrmIssuer
)
$ErrorActionPreference = "Stop"
$bin = Join-Path $env:ProgramFiles "GTTS"
$state = Join-Path $env:ProgramData "GTTS"
$service = "GttsAgent"

# İkililer
New-Item -ItemType Directory -Force -Path $bin | Out-Null
foreach ($f in "gtts-agent.exe", "gtts-tray.exe", "gtts-ui.exe") { Copy-Item -Force (Join-Path $PSScriptRoot $f) $bin }

# Durum klasörü: anahtarlar (DPAPI), token'lar ve kuyruk. Yalnızca SYSTEM ve yöneticiler.
New-Item -ItemType Directory -Force -Path $state | Out-Null
icacls $state /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" | Out-Null
$envFile = Join-Path $state "agent.env"
if (-not (Test-Path $envFile)) {
    "GTTS_SERVER_URL=$ServerUrl`r`nGTTS_CRM_ISSUER=$CrmIssuer`r`n" | Set-Content -Encoding UTF8 $envFile
}

# Sistem servisi (LocalSystem; oturum, kilit ve güç olaylarını alır). Çökerse yeniden başlar.
if (-not (Get-Service $service -ErrorAction SilentlyContinue)) {
    sc.exe create $service binPath= "`"$bin\gtts-agent.exe`" service" start= delayed-auto obj= LocalSystem DisplayName= "SyncHUB çalışma süresi ajanı" | Out-Null
    sc.exe description $service "Oturum, kilit ve uyku olaylarını kaydeder; içerik toplamaz." | Out-Null
    sc.exe failure $service reset= 86400 actions= restart/5000/restart/5000/restart/30000 | Out-Null
}

# Tepsi: her kullanıcının oturumu açılınca başlar (boşta algılama, menü, pencereler).
New-ItemProperty -Force -Path "HKLM:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "GttsTray" -Value "`"$bin\gtts-tray.exe`"" | Out-Null

Write-Host "Kuruldu. Cihazı kaydetmek için (yönetici olarak):"
Write-Host "  & `"$bin\gtts-agent.exe`" register --sahiplik SIRKET"
Write-Host "Sonra: Start-Service $service"
