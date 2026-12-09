# SyncHUB ajanı MSI paketini derler (Windows; WiX 5 .NET aracı).
#   dotnet tool install --global wix --version 5.0.2
#   wix extension add -g WixToolset.Util.wixext/5.0.2
#   cargo build --release -p gtts-agent -p gtts-tray -p gtts-ui      (agent klasöründe)
#   powershell -File packaging\windows\build-msi.ps1 [-BinDir target\release] [-Out gtts-agent.msi]
# İmza (isteğe bağlı; sign.ps1): -SignPfx (parola GTTS_SIGN_PASSWORD) ya da -SignThumbprint verilirse
# ikililer MSI'a girmeden önce bir kopyada, MSI de derlendikten sonra imzalanır. Ortam değişkenleri:
# GTTS_SIGN_PFX, GTTS_SIGN_THUMBPRINT, GTTS_SIGN_TIMESTAMP_URL.
# -ServerUrl ve -CrmIssuer verilirse pakete varsayılan adres olarak gömülür: çift tıklamayla kurulur
# (komut satırındaki SERVER_URL/CRM_ISSUER ve önceki kurulumun değerleri yine önce gelir).
param(
    [string] $BinDir = (Join-Path $PSScriptRoot "..\..\target\release"),
    [string] $Out = (Join-Path $PSScriptRoot "..\..\target\gtts-agent.msi"),
    [string] $ServerUrl,
    [string] $CrmIssuer,
    [string] $SignPfx = $env:GTTS_SIGN_PFX,
    [string] $SignThumbprint = $env:GTTS_SIGN_THUMBPRINT,
    [string] $TimestampUrl = $env:GTTS_SIGN_TIMESTAMP_URL
)
$ErrorActionPreference = "Stop"
$sign = [bool] ($SignPfx -or $SignThumbprint)
$signArgs = @{ TimestampUrl = $TimestampUrl }
if ($SignPfx) { $signArgs.Pfx = $SignPfx } else { $signArgs.Thumbprint = $SignThumbprint }
$exes = "gtts-agent.exe", "gtts-tray.exe", "gtts-ui.exe"

# Sürüm: Cargo çalışma alanının sürümü (MSI x.y.z biçimi).
$meta = cargo metadata --no-deps --format-version 1 --manifest-path (Join-Path $PSScriptRoot "..\..\Cargo.toml") | ConvertFrom-Json
$version = ($meta.packages | Where-Object name -eq "gtts-agent").version -replace "[-+].*$", ""

# Temiz Windows'ta Visual C++ çalışma zamanı yoktur: ikililer ona bağlıysa paket derlenmez
# (.cargo/config.toml → crt-static).
. (Join-Path $PSScriptRoot "pe-imports.ps1")
foreach ($f in $exes) {
    $p = Join-Path $BinDir $f
    if (-not (Test-Path $p)) { throw "$f bulunamadı: $BinDir (önce cargo build --release)" }
    # Kültürden bağımsız: Türkçe Windows'ta -match "VCRUNTIME"i "vcruntime" ile eşlemez (I → ı).
    $vc = Get-PeImports $p | Where-Object { [regex]::IsMatch($_, '^(vcruntime|msvcp)\d', 'IgnoreCase, CultureInvariant') }
    if ($vc) { throw "$f Visual C++ çalışma zamanına bağlı ($($vc -join ', ')); agent klasöründe derleyin (.cargo/config.toml, crt-static)" }
    # comctl32 kullanan ikili Common Controls v6 manifesti olmadan açılamaz (0xC0000139; gtts-tray/build.rs).
    $usesComctl = Get-PeImports $p | Where-Object { [string]::Equals($_, "comctl32.dll", [StringComparison]::OrdinalIgnoreCase) }
    if ($usesComctl -and -not [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes((Resolve-Path $p).Path)).Contains("Microsoft.Windows.Common-Controls")) {
        throw "$f comctl32 kullanıyor ama Common Controls v6 manifesti gömülü değil"
    }
}

$stage = $null
try {
    if ($sign) {
        # cargo'nun çıktısı değişmesin: imza bir kopyaya atılır, MSI kopyadan derlenir.
        $stage = Join-Path ([IO.Path]::GetTempPath()) "gtts-imzali-$([guid]::NewGuid())"
        New-Item -ItemType Directory $stage | Out-Null
        foreach ($f in $exes) { Copy-Item (Join-Path $BinDir $f) $stage }
        & (Join-Path $PSScriptRoot "sign.ps1") -Files ($exes | ForEach-Object { Join-Path $stage $_ }) @signArgs
        $BinDir = $stage
    }

    $defines = @("-d", "BinDir=$((Resolve-Path $BinDir).Path)", "-d", "Version=$version")
    foreach ($v in @(@("VarsayilanSunucu", $ServerUrl), @("VarsayilanCrm", $CrmIssuer))) {
        if (-not $v[1]) { continue }
        if (-not ($v[1].StartsWith("https://") -or $v[1].StartsWith("http://localhost"))) { throw "$($v[0]) https:// ile başlamalı: $($v[1])" }
        $defines += @("-d", "$($v[0])=$($v[1].TrimEnd('/'))")
    }
    wix build (Join-Path $PSScriptRoot "gtts-agent.wxs") -arch x64 -ext WixToolset.Util.wixext @defines -o $Out
    if ($LASTEXITCODE -ne 0) { throw "wix build başarısız ($LASTEXITCODE)" }

    if ($sign) { & (Join-Path $PSScriptRoot "sign.ps1") -Files $Out @signArgs }
} finally {
    if ($stage) { Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue }
}
Write-Host "MSI: $Out (sürüm $version$(if ($sign) { ', imzalı' } else { ', imzasız' }))"
