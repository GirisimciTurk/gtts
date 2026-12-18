# SyncHUB kurulumu: şirket bilgisayarına SyncHUB ajanını kurar ya da günceller. Yönetici PowerShell'de:
#
#   irm https://<sunucu>/depo/windows/kur.ps1 | iex
#
# Yönetici olmayan PowerShell'de çalıştırılırsa kurulum yapılmaz: Windows yönetici onayı (UAC) istenir ve
# betik yönetici penceresinde baştan çalışır; onay verilmezse durur.
#
# Kişisel bilgisayarda önce:  $env:GTTS_SAHIPLIK = "KISISEL"
#
# 1. Şirketin SyncHUB imza sertifikası bu bilgisayarda güvenilir olur (Güvenilen Kök Sertifika Yetkilileri
#    ve Güvenilen Yayımcılar). Windows paketi "Bilinmeyen yayımcı" diye engellemez; ajan da sonraki
#    güncellemelerin aynı sertifikayla imzalandığını denetler.
# 2. Depodaki güncel MSI indirilir (PowerShell indirdiği için SmartScreen sormaz); SHA-256 özeti
#    (surum.json) ve imzacısı (bu sertifika) denetlenir.
# 3. Sessizce kurulur. Windows 11'in Akıllı Uygulama Denetimi paketi engellerse (tanınmış bir sertifika yetkilisinin
#    imzası yok) ne kaybedileceği söylenir ve yalnız kişi EVET yazarsa denetim kapatılıp kurulum yeniden denenir.
#    Ardından SyncHUB saatin yanındaki tepside açılır; çalışan şirket e-postası ve şifresiyle girer.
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
        Write-Host "SyncHUB kurulumu yönetici yetkisi ister; Windows onay soracak." -ForegroundColor Yellow
        $komut = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; "
        if ($env:GTTS_SAHIPLIK) { $komut += "`$env:GTTS_SAHIPLIK = '$($env:GTTS_SAHIPLIK)'; " }
        $komut += "irm '$depo/kur.ps1' | iex"
        try {
            Start-Process -FilePath "powershell.exe" -Verb RunAs -ErrorAction Stop `
                -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-Command", $komut)
            Write-Host "Kurulum açılan yönetici penceresinde sürüyor."
        } catch {
            Write-Host "Yönetici onayı verilmedi; SyncHUB kurulmadı. Yönetici hesabıyla yeniden deneyin ya da sistem yöneticinize başvurun." -ForegroundColor Red
        }
        return
    }
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $global:GTTS_KURULUM_HATASI = $false
    try {
        Write-Host "==> İmza sertifikası"
        $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new([Convert]::FromBase64String($sertifika))
        foreach ($ad in "Root", "TrustedPublisher") {
            $st = [Security.Cryptography.X509Certificates.X509Store]::new($ad, "LocalMachine")
            $st.Open("ReadWrite")
            try { $st.Add($cert) } finally { $st.Close() }
        }
        Write-Host "    $($cert.Subject), $($cert.NotAfter.ToString('yyyy-MM-dd'))'e kadar geçerli ($($cert.Thumbprint))"

        try { $surum = Invoke-RestMethod -UseBasicParsing "$depo/surum.json" }
        catch { throw "SyncHUB deposuna ulaşılamadı ($depo); internet bağlantısını kontrol edip yeniden deneyin." }
        if ("$($surum.dosya)" -cnotmatch '^gtts-agent-[0-9.]+\.msi$' -or "$($surum.sha256)" -cnotmatch '^[0-9a-f]{64}$') {
            throw "Depodaki sürüm bilgisi okunamadı."
        }
        $kurulu = Get-ItemProperty "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*" -ErrorAction SilentlyContinue |
            # Ürünün eski adı "GTTS Ajanı" (9 Aralık 2026'ya kadar): o sürümler de bulunur ve yükseltilir.
            Where-Object { "$($_.DisplayName)" -clike "SyncHUB Aja*" -or "$($_.DisplayName)" -clike "GTTS Aja*" } | Select-Object -First 1

        if ($kurulu -and $kurulu.DisplayVersion -eq $surum.surum) {
            Write-Host "==> SyncHUB $($surum.surum) zaten kurulu"
        } else {
            $once = if ($kurulu) { " (kurulu sürüm: $($kurulu.DisplayVersion))" } else { "" }
            Write-Host "==> SyncHUB $($surum.surum) indiriliyor$once"
            $klasor = Join-Path $env:TEMP "gtts-kurulum"
            New-Item -ItemType Directory -Force -Path $klasor | Out-Null
            $msi = Join-Path $klasor $surum.dosya
            try { Invoke-WebRequest -UseBasicParsing "$depo/$($surum.dosya)" -OutFile $msi }
            catch { throw "SyncHUB paketi indirilemedi; internet bağlantısını kontrol edip yeniden deneyin." }
            $ozet = (Get-FileHash -LiteralPath $msi -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($ozet -ne $surum.sha256) { throw "İndirilen paket bozuk ya da değiştirilmiş (özet uyuşmuyor); yeniden deneyin." }
            $imza = Get-AuthenticodeSignature -LiteralPath $msi
            if ($imza.Status -ne "Valid" -or $imza.SignerCertificate.Thumbprint -ne $cert.Thumbprint) {
                throw "İndirilen paket şirketin SyncHUB imzasını taşımıyor; kurulmadı (imza: $($imza.Status), $($imza.SignerCertificate.Subject))."
            }

            Write-Host "==> Kuruluyor"
            $gunluk = Join-Path $klasor "kurulum.log"
            $argumanlar = @("/i", "`"$msi`"", "/qn", "/norestart", "/l*v", "`"$gunluk`"")
            if ($ozellikler) { $argumanlar += $ozellikler }
            if ($env:GTTS_SAHIPLIK) { $argumanlar += "SAHIPLIK=$env:GTTS_SAHIPLIK" }
            $sacAnahtar = "HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy"
            foreach ($deneme in 1..2) {
                $baslangic = Get-Date
                $p = Start-Process -FilePath (Join-Path $env:SystemRoot "System32\msiexec.exe") -ArgumentList $argumanlar -Wait -PassThru
                if ($p.ExitCode -eq 1618) { throw "Bu bilgisayarda başka bir kurulum sürüyor; bitince yeniden deneyin." }
                if ($p.ExitCode -eq 0 -or $p.ExitCode -eq 3010) { break }
                # Windows'un uygulama denetimi (Akıllı Uygulama Denetimi ya da şirket ilkesi) SyncHUB'ı engellediyse
                # nedeni açıkça söylenir. İki biçimde görünür:
                # - paketin kendisi reddedilir: msiexec 1625 ve günlükte "Note: 1: 1718" (dijital imza ilkesi). Windows
                #   paketi C:\Windows\Installer\<sayı>.msi adıyla denetlediği için olayın metninde "gtts" geçmez.
                # - paket geçer, servis başlamaz ve kurulum geri alınır (1603): olayda gtts-agent.exe adı geçer.
                $imzaReddi = $p.ExitCode -eq 1625 -and (Select-String -LiteralPath $gunluk -SimpleMatch "Note: 1: 1718" -Quiet -ErrorAction SilentlyContinue)
                $engel = $imzaReddi -or (Get-WinEvent -LogName "Microsoft-Windows-CodeIntegrity/Operational" -MaxEvents 50 -ErrorAction SilentlyContinue |
                    Where-Object { $_.TimeCreated -ge $baslangic -and $_.Id -in 3033, 3077 -and ($_.Message -like "*gtts*" -or $_.Message -like "*\Windows\Installer\*") } |
                    Select-Object -First 1)
                if (-not $engel) { throw "Kurulum tamamlanamadı (msiexec $($p.ExitCode)). Kurulum günlüğü: $gunluk" }
                $sac = (Get-ItemProperty $sacAnahtar -ErrorAction SilentlyContinue).VerifiedAndReputablePolicyState
                if ($deneme -gt 1) {
                    throw "Akıllı Uygulama Denetimi kapatıldı ama Windows yeniden başlatılmadan geçerli olmadı. Bilgisayarı yeniden başlatıp aynı komutu bir kez daha çalıştırın."
                }
                if ($sac -ne 1) {
                    throw "Windows'un uygulama denetimi ya da şirket ilkesi SyncHUB paketini engelledi, hiçbir şey kurulmadı. Sistem yöneticinize başvurun (msiexec $($p.ExitCode); günlük: $gunluk)."
                }
                # Akıllı Uygulama Denetimi açıkken (1) yalnız Microsoft'un tanıdığı bir sertifika yetkilisinin imzası
                # geçer; şirketin kendi sertifikasını güvenilir yapmak ona yetmez. Kapatmak yalnız kişinin açık onayıyla:
                # Windows çoğu sürümde yeniden açılmasına izin vermez, bu yüzden ne kaybedileceği önce söylenir. Onay
                # verilmezse ya da sorulamıyorsa (etkileşimsiz çalıştırma) hiçbir şey değişmez.
                Write-Host ""
                Write-Host "Bu bilgisayarda Akıllı Uygulama Denetimi açık ve SyncHUB'ı engelliyor." -ForegroundColor Yellow
                Write-Host "SyncHUB'ın kurulup çalışabilmesi için bu korumanın kapatılması gerekiyor. Akıllı Uygulama Denetimi," -ForegroundColor Yellow
                Write-Host "Windows'un tanımadığı ya da imzasız programları çalıştırmadan durduran ek bir korumadır; Microsoft" -ForegroundColor Yellow
                Write-Host "Defender ve güvenlik duvarı açık kalır. Windows çoğu bilgisayarda bu korumanın sonradan yeniden" -ForegroundColor Yellow
                Write-Host "açılmasına izin vermez." -ForegroundColor Yellow
                $cevap = if ([Environment]::UserInteractive) { Read-Host "Kapatıp kuruluma devam etmek için EVET yazın (vazgeçmek için Enter)" } else { "" }
                if ("$cevap".Trim() -cne "EVET") {
                    throw "Akıllı Uygulama Denetimi açık kaldı; SyncHUB kurulmadı, hiçbir şey değişmedi."
                }
                Set-ItemProperty -LiteralPath $sacAnahtar -Name VerifiedAndReputablePolicyState -Value 0 -Type DWord
                $ci = Join-Path $env:SystemRoot "System32\CiTool.exe"
                if (Test-Path -LiteralPath $ci) { & $ci --refresh --json | Out-Null }
                Start-Sleep -Seconds 3
                Write-Host "==> Akıllı Uygulama Denetimi kapatıldı; yeniden kuruluyor"
            }
            Remove-Item -LiteralPath $msi
        }

        # Servis kurulumdan hemen sonra bir süre "başlatılıyor" durumunda olabilir.
        $servis = $null
        foreach ($i in 1..15) {
            $servis = Get-Service GttsAgent -ErrorAction SilentlyContinue
            if ($servis -and $servis.Status -eq "Running") { break }
            Start-Sleep -Seconds 1
        }
        if (-not $servis -or $servis.Status -ne "Running") {
            throw "SyncHUB kuruldu ama servisi başlamadı. Bilgisayarı yeniden başlatın; sürerse sistem yöneticinize başvurun."
        }
        Write-Host "==> Tamam. SyncHUB saatin yanındaki simgede çalışıyor. Tarayıcıda giriş sayfası açılırsa şirket e-postanız ve şifrenizle giriş yapın." -ForegroundColor Green
    } catch {
        # Ham PowerShell hata kaydı yerine kısa neden ve ne yapılacağı; çift tıklanan .cmd çıkış kodunu buradan alır.
        $global:GTTS_KURULUM_HATASI = $true
        Write-Host ""
        Write-Host "SyncHUB kurulamadı: $($_.Exception.Message)" -ForegroundColor Red
        Write-Host "Sorun sürerse bu pencerenin ekran görüntüsünü sistem yöneticinize gönderin." -ForegroundColor Yellow
    }
}
