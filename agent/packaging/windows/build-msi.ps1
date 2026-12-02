# GTTS ajanı MSI paketini derler (Windows; WiX 5 .NET aracı).
#   dotnet tool install --global wix --version 5.0.2
#   wix extension add -g WixToolset.Util.wixext/5.0.2
#   cargo build --release -p gtts-agent -p gtts-tray -p gtts-ui      (agent klasöründe)
#   powershell -File packaging\windows\build-msi.ps1 [-BinDir target\release] [-Out gtts-agent.msi]
param(
    [string] $BinDir = (Join-Path $PSScriptRoot "..\..\target\release"),
    [string] $Out = (Join-Path $PSScriptRoot "..\..\target\gtts-agent.msi")
)
$ErrorActionPreference = "Stop"

# Sürüm: Cargo çalışma alanının sürümü (MSI x.y.z biçimi).
$meta = cargo metadata --no-deps --format-version 1 --manifest-path (Join-Path $PSScriptRoot "..\..\Cargo.toml") | ConvertFrom-Json
$version = ($meta.packages | Where-Object name -eq "gtts-agent").version -replace "[-+].*$", ""

foreach ($f in "gtts-agent.exe", "gtts-tray.exe", "gtts-ui.exe") {
    if (-not (Test-Path (Join-Path $BinDir $f))) { throw "$f bulunamadı: $BinDir (önce cargo build --release)" }
}

wix build (Join-Path $PSScriptRoot "gtts-agent.wxs") -arch x64 -ext WixToolset.Util.wixext `
    -d "BinDir=$((Resolve-Path $BinDir).Path)" -d "Version=$version" -o $Out
if ($LASTEXITCODE -ne 0) { throw "wix build başarısız ($LASTEXITCODE)" }
Write-Host "MSI: $Out (sürüm $version)"
