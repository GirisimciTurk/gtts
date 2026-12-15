# MSI uçtan uca denemesi (yönetici; CI'da windows-latest). Bilgisayara gerçekten kurar ve kaldırır:
# yalnızca deneme makinesinde çalıştırın.
#   powershell -File test-msi.ps1 -Msi gtts-agent.msi -UpgradeMsi gtts-agent-2.msi
# İkinci paket aynı kaynaktan ayrı bir derlemedir (farklı ürün kodu): yükseltmeyi dener.
# -AddressedMsi: adresleri derlemede gömülü paket (build-msi.ps1 -ServerUrl https://gtts.example.com/api/v1
# -CrmIssuer https://crm.example.com); parametresiz kurulumu dener.
# -SignerThumbprint verilirse paketlerin ve kurulan ikililerin o sertifikayla imzalı olduğu denetlenir;
# -TrustedSigner ayrıca imzanın bu makinede güvenilir (Valid) olmasını ister.
param(
    [Parameter(Mandatory)] [string] $Msi,
    [Parameter(Mandatory)] [string] $UpgradeMsi,
    [string] $AddressedMsi,
    [string] $SignerThumbprint,
    [switch] $TrustedSigner
)
$ErrorActionPreference = "Stop"
$Msi = (Resolve-Path $Msi).Path
$UpgradeMsi = (Resolve-Path $UpgradeMsi).Path
$bin = Join-Path $env:ProgramFiles "GTTS"
$state = Join-Path $env:ProgramData "GTTS"
$svc = "GttsAgent"
$tmp = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$logDir = Join-Path $tmp "gtts-msi"
New-Item -ItemType Directory -Force $logDir | Out-Null
$script:n = 0

function Check([bool] $ok, [string] $what) {
    if (-not $ok) { throw "BAŞARISIZ: $what" }
    Write-Host "  ok  $what"
}

function Msiexec([string[]] $arguments, [string] $name) {
    $script:n++
    $log = Join-Path $logDir "$($script:n)-$name.log"
    $p = Start-Process msiexec.exe -ArgumentList ($arguments + @("/qn", "/norestart", "/l*v", "`"$log`"")) -Wait -PassThru
    Write-Host "msiexec $name → $($p.ExitCode) ($log)"
    return $p.ExitCode
}

function CheckSigned([string] $path) {
    $sig = Get-AuthenticodeSignature $path
    $name = Split-Path $path -Leaf
    Check ($sig.Status -notin "NotSigned", "HashMismatch", "NotSupportedFileFormat", "Incompatible") "$name imzalı ($($sig.Status))"
    Check ($sig.SignerCertificate.Thumbprint -eq $SignerThumbprint) "$name SyncHUB sertifikasıyla imzalı"
    if ($TrustedSigner) { Check ($sig.Status -eq "Valid") "$name imzası güvenilir" }
}

function RegValue([string] $path, [string] $name) {
    (Get-ItemProperty -Path $path -Name $name -ErrorAction SilentlyContinue).$name
}

function WaitFor([scriptblock] $cond, [int] $seconds = 60) {
    for ($i = 0; $i -lt $seconds; $i++) { if (& $cond) { return $true }; Start-Sleep 1 }
    return $false
}

$server = "https://gtts.example.com/api/v1"
$crm = "https://crm.example.com"

if ($SignerThumbprint) {
    Write-Host "0. İmza"
    CheckSigned $Msi
    CheckSigned $UpgradeMsi
}

Write-Host "1. Ayarsız ya da https olmayan adresle kurulmaz"
Check ((Msiexec @("/i", "`"$Msi`"") "ayarsiz") -eq 1603) "ayarsız kurulum reddedildi (1603)"
Check ((Msiexec @("/i", "`"$Msi`"", "SERVER_URL=ftp://x", "CRM_ISSUER=$crm") "https-degil") -eq 1603) "https olmayan adres reddedildi"
Check ((Msiexec @("/i", "`"$Msi`"", "SERVER_URL=$server", "CRM_ISSUER=$crm", "SAHIPLIK=OZEL") "sahiplik-gecersiz") -eq 1603) "geçersiz sahiplik reddedildi"
Check (-not (Get-Service $svc -ErrorAction SilentlyContinue)) "servis kurulmadı"

Write-Host "2. Kurulum"
Check ((Msiexec @("/i", "`"$Msi`"", "SERVER_URL=$server", "CRM_ISSUER=$crm") "kurulum") -eq 0) "kurulum başarılı"
foreach ($f in "gtts-agent.exe", "gtts-tray.exe", "gtts-ui.exe") {
    Check (Test-Path (Join-Path $bin $f)) "$f kuruldu"
    if ($SignerThumbprint) { CheckSigned (Join-Path $bin $f) }
}
$s = Get-Service $svc
Check ($s.StartType -eq "Automatic") "servis otomatik başlar"
Check ((RegValue "HKLM:\SYSTEM\CurrentControlSet\Services\$svc" "DelayedAutostart") -eq 1) "gecikmeli otomatik başlatma"
Check ((RegValue "HKLM:\SYSTEM\CurrentControlSet\Services\$svc" "ImagePath") -like "*gtts-agent.exe*service") "servis 'service' argümanıyla çalışır"
Check ((RegValue "HKLM:\SYSTEM\CurrentControlSet\Services\$svc" "ObjectName") -eq "LocalSystem") "servis LocalSystem hesabıyla"
Check ((sc.exe qfailure $svc | Out-String) -match "RESTART") "çökünce yeniden başlar"
Check (WaitFor { (Get-Service $svc).Status -eq "Running" }) "servis çalışıyor (cihaz kaydı bekleniyor)"
Check ((RegValue "HKLM:\SOFTWARE\GTTS" "ServerUrl") -eq $server) "sunucu adresi kayıt defterinde"
Check ((RegValue "HKLM:\SOFTWARE\GTTS" "CrmIssuer") -eq $crm) "CRM adresi kayıt defterinde"
Check ((RegValue "HKLM:\SOFTWARE\GTTS" "Sahiplik") -eq "SIRKET") "sahiplik verilmezse şirket cihazı"
Check ((RegValue "HKLM:\Software\Microsoft\Windows\CurrentVersion\Run" "GttsTray") -eq "`"$bin\gtts-tray.exe`"") "tepsi her oturumda başlar"
# ARPPRODUCTICON: Windows Installer simgeyi önbelleğe alır ve yolunu ürün kaydının ProductIcon değerine yazar.
$urunler = Get-ChildItem "HKLM:\SOFTWARE\Classes\Installer\Products" | Get-ItemProperty
$urun = $urunler | Where-Object { $_.ProductName -eq "SyncHUB Ajanı" }
if (-not $urun) { Write-Host "Kurulu ürünler: $(($urunler | ForEach-Object ProductName) -join ', ')" }
Check ($urun -and $urun.ProductIcon -like "*gtts.ico" -and (Test-Path $urun.ProductIcon)) "Programlar ve Özellikler'de SyncHUB logosu ($($urun.ProductIcon))"
Check (WaitFor { (Test-Path "$state\agent.log") -and ((Get-Content "$state\agent.log" -Raw -Encoding utf8) -match "register --sahiplik") }) "ajan ayarları kayıt defterinden okudu ve kayıt bekliyor"

$acl = Get-Acl $state
Check ($acl.AreAccessRulesProtected) "durum klasörü üst klasörden izin devralmaz"
$sids = $acl.Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique
Check ((($sids -join ",") -eq "S-1-5-18,S-1-5-32-544")) "durum klasörüne yalnızca SYSTEM ve Yöneticiler erişir ($($sids -join ','))"

Write-Host "3. Yükseltme: ayar verilmezse kayıtlı değerler korunur, verilirse güncellenir"
Check ((Msiexec @("/i", "`"$UpgradeMsi`"") "yukseltme") -eq 0) "yükseltme başarılı"
Check ((RegValue "HKLM:\SOFTWARE\GTTS" "ServerUrl") -eq $server) "sunucu adresi korundu"
Check (WaitFor { (Get-Service $svc).Status -eq "Running" }) "servis yükseltmeden sonra çalışıyor"
Check (Test-Path "$state\agent.log") "durum klasörü yükseltmede kaldı"
$server2 = "https://gtts2.example.com/api/v1"
Check ((Msiexec @("/i", "`"$Msi`"", "SERVER_URL=$server2") "adres-degisimi") -eq 0) "yeni adresle yükseltme başarılı"
Check ((RegValue "HKLM:\SOFTWARE\GTTS" "ServerUrl") -eq $server2) "sunucu adresi güncellendi"
Check ((RegValue "HKLM:\SOFTWARE\GTTS" "CrmIssuer") -eq $crm) "CRM adresi korundu"
Check ((Msiexec @("/i", "`"$UpgradeMsi`"", "SAHIPLIK=KISISEL") "sahiplik-degisimi") -eq 0) "kişisel cihaz olarak yükseltme başarılı"
Check ((Msiexec @("/i", "`"$Msi`"") "sahiplik-korunur") -eq 0) "ayarsız yükseltme başarılı"
Check ((RegValue "HKLM:\SOFTWARE\GTTS" "Sahiplik") -eq "KISISEL") "sahiplik korundu"

Write-Host "3b. Otomatik güncellemenin kurulum adımı: ajan imzayı denetler, msiexec'i kendinden bağımsız başlatır"
$guncellemeLog = Join-Path $state "guncelleme\msiexec-elle.log"
& (Join-Path $bin "gtts-agent.exe") install-update $UpgradeMsi
Check ($LASTEXITCODE -eq 0) "ajan kurulumu başlattı"
# The "Installation success" line follows the Windows display language; this one does not.
$bitti = WaitFor { (Test-Path $guncellemeLog) -and (Select-String -Path $guncellemeLog -Pattern "MainEngineThread is returning \d+" -Quiet) } 300
if (Test-Path $guncellemeLog) { Copy-Item $guncellemeLog (Join-Path $logDir "ajan-guncelleme.log") }
Check $bitti "ajanın başlattığı kurulum bitti"
Check (Select-String -Path $guncellemeLog -Pattern "MainEngineThread is returning 0" -Quiet) "ajanın başlattığı yükseltme başarılı"
Check (WaitFor { (Get-Service $svc).Status -eq "Running" }) "servis güncellemeden sonra çalışıyor"
Check ((RegValue "HKLM:\SOFTWARE\GTTS" "ServerUrl") -eq $server2) "güncellemede sunucu adresi korundu"
Check ((RegValue "HKLM:\SOFTWARE\GTTS" "Sahiplik") -eq "KISISEL") "güncellemede sahiplik korundu"

Write-Host "4. Kaldırma"
Check ((Msiexec @("/x", "`"$UpgradeMsi`"") "kaldirma") -eq 0) "kaldırma başarılı"
Check (-not (Get-Service $svc -ErrorAction SilentlyContinue)) "servis silindi"
Check (-not (Test-Path (Join-Path $bin "gtts-agent.exe"))) "ikililer silindi"
Check (-not (Test-Path "HKLM:\SOFTWARE\GTTS")) "ayarlar silindi"
Check ($null -eq (RegValue "HKLM:\Software\Microsoft\Windows\CurrentVersion\Run" "GttsTray")) "tepsi başlangıçtan çıkarıldı"
Check (Test-Path "$state\agent.log") "durum klasörü (kimlik, kuyruk) kaldı"

if ($AddressedMsi) {
    Write-Host "5. Adresleri gömülü paket: parametresiz kurulur, komut satırı yine önce gelir"
    $AddressedMsi = (Resolve-Path $AddressedMsi).Path
    Check ((Msiexec @("/i", "`"$AddressedMsi`"") "adresli") -eq 0) "parametresiz kurulum başarılı"
    Check ((RegValue "HKLM:\SOFTWARE\GTTS" "ServerUrl") -eq $server) "gömülü sunucu adresi yazıldı"
    Check ((RegValue "HKLM:\SOFTWARE\GTTS" "CrmIssuer") -eq $crm) "gömülü CRM adresi yazıldı"
    Check ((RegValue "HKLM:\SOFTWARE\GTTS" "Sahiplik") -eq "SIRKET") "şirket cihazı"
    Check (WaitFor { (Get-Service $svc).Status -eq "Running" }) "servis çalışıyor"
    Check ((Msiexec @("/x", "`"$AddressedMsi`"") "adresli-kaldirma") -eq 0) "kaldırma başarılı"
    Check ((Msiexec @("/i", "`"$AddressedMsi`"", "SERVER_URL=$server2") "adresli-komut-satiri") -eq 0) "komut satırı adresiyle kurulum başarılı"
    Check ((RegValue "HKLM:\SOFTWARE\GTTS" "ServerUrl") -eq $server2) "komut satırındaki adres gömülüden önce gelir"
    Check ((Msiexec @("/x", "`"$AddressedMsi`"") "adresli-kaldirma-2") -eq 0) "kaldırma başarılı"
}

Write-Host "MSI denemesi tamam."
