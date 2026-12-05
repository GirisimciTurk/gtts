# GTTS kurulumu: şirket bilgisayarına GTTS ajanını kurar ya da günceller. Yönetici PowerShell'de:
#
#   irm https://<sunucu>/depo/windows/kur.ps1 | iex
#
# Yönetici olmayan PowerShell'de çalıştırılırsa kurulum yapılmaz: Windows yönetici onayı (UAC) istenir ve
# betik yönetici penceresinde baştan çalışır; onay verilmezse durur.
#
# Kişisel bilgisayarda önce:  $env:GTTS_SAHIPLIK = "KISISEL"
#
# 1. Şirketin GTTS imza sertifikası bu bilgisayarda güvenilir olur (Güvenilen Kök Sertifika Yetkilileri
#    ve Güvenilen Yayımcılar). Windows paketi "Bilinmeyen yayımcı" diye engellemez; ajan da sonraki
#    güncellemelerin aynı sertifikayla imzalandığını denetler.
# 2. Depodaki güncel MSI indirilir (PowerShell indirdiği için SmartScreen sormaz); SHA-256 özeti
#    (surum.json) ve imzacısı (bu sertifika) denetlenir.
# 3. Sessizce kurulur. GTTS saatin yanındaki tepside açılır; çalışan şirket e-postası ve şifresiyle girer.
#
# Şablondur: deploy/depo-yayinla.sh --alan, depo adresini, kurulum özelliklerini ve sertifikayı
# (agent/packaging/windows/gtts-imza.cer) doldurup depoya koyar. Windows PowerShell 5.1 ile çalışır.
& {
    $ErrorActionPreference = "Stop"
    # 5.1'de ilerleme çubuğu indirmeyi çok yavaşlatır.
    $ProgressPreference = "SilentlyContinue"
    $depo = "__DEPO__"
    $ozellikler = "__OZELLIKLER__"
    $sertifika = "__SERTIFIKA__"

    if ($env:GTTS_SAHIPLIK -and $env:GTTS_SAHIPLIK -cnotmatch '^(SIRKET|KISISEL)$') {
        Write-Host "GTTS_SAHIPLIK SIRKET ya da KISISEL olmalı." -ForegroundColor Red
        return
    }
    $kimlik = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $kimlik.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        # Kurulum yönetici yetkisi ister: aynı betik yönetici penceresinde baştan çalıştırılır. Ortam
        # değişkenleri yükseltilen sürece geçmediği için sahiplik komutla birlikte verilir.
        Write-Host "GTTS kurulumu yönetici yetkisi ister; Windows onay soracak." -ForegroundColor Yellow
        $komut = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; "
        if ($env:GTTS_SAHIPLIK) { $komut += "`$env:GTTS_SAHIPLIK = '$($env:GTTS_SAHIPLIK)'; " }
        $komut += "irm '$depo/kur.ps1' | iex"
        try {
            Start-Process -FilePath "powershell.exe" -Verb RunAs -ErrorAction Stop `
                -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-Command", $komut)
            Write-Host "Kurulum açılan yönetici penceresinde sürüyor."
        } catch {
            Write-Host "Yönetici onayı verilmedi; GTTS kurulmadı. Yönetici hesabıyla yeniden deneyin ya da BT birimine başvurun." -ForegroundColor Red
        }
        return
    }
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    Write-Host "==> İmza sertifikası"
    $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new([Convert]::FromBase64String($sertifika))
    foreach ($ad in "Root", "TrustedPublisher") {
        $st = [Security.Cryptography.X509Certificates.X509Store]::new($ad, "LocalMachine")
        $st.Open("ReadWrite")
        try { $st.Add($cert) } finally { $st.Close() }
    }
    Write-Host "    $($cert.Subject), $($cert.NotAfter.ToString('yyyy-MM-dd'))'e kadar geçerli ($($cert.Thumbprint))"

    $surum = Invoke-RestMethod -UseBasicParsing "$depo/surum.json"
    if ("$($surum.dosya)" -cnotmatch '^gtts-agent-[0-9.]+\.msi$' -or "$($surum.sha256)" -cnotmatch '^[0-9a-f]{64}$') {
        throw "Depodaki surum.json geçersiz"
    }
    $kurulu = Get-ItemProperty "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*" -ErrorAction SilentlyContinue |
        Where-Object { "$($_.DisplayName)" -clike "GTTS Aja*" } | Select-Object -First 1

    if ($kurulu -and $kurulu.DisplayVersion -eq $surum.surum) {
        Write-Host "==> GTTS $($surum.surum) zaten kurulu"
    } else {
        $once = if ($kurulu) { " (kurulu sürüm: $($kurulu.DisplayVersion))" } else { "" }
        Write-Host "==> GTTS $($surum.surum) indiriliyor$once"
        $klasor = Join-Path $env:TEMP "gtts-kurulum"
        New-Item -ItemType Directory -Force -Path $klasor | Out-Null
        $msi = Join-Path $klasor $surum.dosya
        Invoke-WebRequest -UseBasicParsing "$depo/$($surum.dosya)" -OutFile $msi
        $ozet = (Get-FileHash -LiteralPath $msi -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($ozet -ne $surum.sha256) { throw "İndirilen paketin SHA-256 özeti surum.json ile uyuşmuyor" }
        $imza = Get-AuthenticodeSignature -LiteralPath $msi
        if ($imza.Status -ne "Valid" -or $imza.SignerCertificate.Thumbprint -ne $cert.Thumbprint) {
            throw "Paket şirketin GTTS sertifikasıyla imzalı değil (imza durumu: $($imza.Status); imzalayan: $($imza.SignerCertificate.Subject))"
        }

        Write-Host "==> Kuruluyor"
        $gunluk = Join-Path $klasor "kurulum.log"
        $argumanlar = @("/i", "`"$msi`"", "/qn", "/norestart", "/l*v", "`"$gunluk`"")
        if ($ozellikler) { $argumanlar += $ozellikler }
        if ($env:GTTS_SAHIPLIK) { $argumanlar += "SAHIPLIK=$env:GTTS_SAHIPLIK" }
        $p = Start-Process -FilePath (Join-Path $env:SystemRoot "System32\msiexec.exe") -ArgumentList $argumanlar -Wait -PassThru
        if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { throw "Kurulum başarısız (msiexec $($p.ExitCode)); günlük: $gunluk" }
        Remove-Item -LiteralPath $msi
    }

    $servis = Get-Service GttsAgent -ErrorAction SilentlyContinue
    if (-not $servis -or $servis.Status -ne "Running") {
        Write-Host "GTTS servisi çalışmıyor; Hizmetler'de 'GTTS çalışma süresi ajanı'na bakın." -ForegroundColor Yellow
        return
    }
    Write-Host "==> Tamam. GTTS saatin yanındaki tepside açılır; giriş isterse şirket e-postanız ve şifrenizle girin." -ForegroundColor Green
}
