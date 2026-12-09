# Authenticode imzası (signtool, SHA-256). İkililer MSI'a girmeden önce, MSI de derlendikten sonra imzalanır
# (build-msi.ps1 bunu kendisi yapar).
#   sign.ps1 -Files a.exe, b.msi -Pfx imza.pfx                (parola: -Password ya da GTTS_SIGN_PASSWORD)
#   sign.ps1 -Files a.exe, b.msi -Thumbprint <parmak izi>     (CurrentUser\My ya da LocalMachine\My; anahtarı
#                                                             HSM'de / akıllı kartta duran sertifika da olur)
# -TimestampUrl verilirse RFC 3161 zaman damgası eklenir: sertifikanın süresi bitince de imza geçerli kalır.
# Pfx parolası signtool'a komut satırında gider; derleme makinesi paylaşılmamalıdır.
param(
    [Parameter(Mandatory)] [string[]] $Files,
    [string] $Pfx,
    [string] $Password = $env:GTTS_SIGN_PASSWORD,
    [string] $Thumbprint,
    [string] $TimestampUrl,
    [string] $Description = "SyncHUB Ajanı"
)
$ErrorActionPreference = "Stop"

# Windows SDK'nın en yeni signtool'u.
$signtool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" -ErrorAction SilentlyContinue |
    Where-Object { $_.Directory.Parent.Name -as [version] } |
    Sort-Object { [version] $_.Directory.Parent.Name } -Descending | Select-Object -First 1
if (-not $signtool) { throw "signtool.exe bulunamadı (Windows SDK gerekir)" }

$arguments = @("sign", "/fd", "SHA256", "/d", $Description)
if ($Pfx) {
    $Pfx = (Resolve-Path $Pfx).Path
    $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($Pfx, $Password,
        [Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet)
    $arguments += @("/f", $Pfx)
    if ($Password) { $arguments += @("/p", $Password) }
} elseif ($Thumbprint) {
    $Thumbprint = $Thumbprint -replace "\s", ""
    $cert = Get-Item "Cert:\CurrentUser\My\$Thumbprint" -ErrorAction SilentlyContinue
    if ($cert) { $arguments += @("/sha1", $Thumbprint) }
    else {
        $cert = Get-Item "Cert:\LocalMachine\My\$Thumbprint" -ErrorAction SilentlyContinue
        if (-not $cert) { throw "sertifika bulunamadı: $Thumbprint (CurrentUser\My, LocalMachine\My)" }
        $arguments += @("/sm", "/sha1", $Thumbprint)
    }
} else {
    throw "-Pfx ya da -Thumbprint gerekir"
}
if ($TimestampUrl) { $arguments += @("/tr", $TimestampUrl, "/td", "SHA256") }

$paths = @($Files | ForEach-Object { (Resolve-Path $_).Path })
& $signtool.FullName @arguments @paths | Out-Host
if ($LASTEXITCODE -ne 0) { throw "signtool başarısız ($LASTEXITCODE)" }

# İmza dosyada mı ve doğru sertifikayla mı? (Güven zinciri bu makineye bağlı: burada aranmaz.)
foreach ($p in $paths) {
    $sig = Get-AuthenticodeSignature $p
    if ($sig.Status -in "NotSigned", "HashMismatch", "NotSupportedFileFormat", "Incompatible") {
        throw "imza yok ya da bozuk: $p ($($sig.Status))"
    }
    if ($sig.SignerCertificate.Thumbprint -ne $cert.Thumbprint) { throw "başka sertifikayla imzalı: $p" }
    Write-Host "imzalandı: $p ($($sig.Status); $($cert.Subject))"
}
