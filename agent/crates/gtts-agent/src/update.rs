//! Windows ajanının kendini güncellemesi. Sunucu `/agent/config` yanıtında paket deposundaki en son
//! Windows sürümünü duyurur (`guncelleme`); ajan kendi sürümünden yeniyse MSI'ı aynı sunucunun /depo/
//! yolundan indirir, SHA-256 özetini ve (ajan geçerli bir imzayla imzalıysa) imzacısını doğrular,
//! msiexec ile sessizce kurar. Kurulum servisi durdurur, dosyaları değiştirir ve yeniden başlatır;
//! tepsiyi yeni servis oturumlarda açar. Linux'ta güncelleme paket deposundan (apt, pacman) gelir.
//!
//! İndirilen dosya C:\ProgramData\GTTS\guncelleme altına yazılır: klasör yalnızca SYSTEM ve
//! yöneticilere açıktır (MSI'daki izin), doğrulamayla kurulum arasında dosyayı kimse değiştiremez.

// Linux'ta yalnızca testlerde kullanılır; kurulum adımı Windows'a özgü.
#![cfg_attr(not(windows), allow(dead_code))]

use std::path::{Path, PathBuf};

use anyhow::Context;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Bu ikilinin sürümü. CI'da çalışma alanı sürümü derleme numarasıyla değiştirilir (0.1.<çalışma no>).
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Başarısız bir kurulum aynı sürüm için bu süre geçmeden yeniden denenmez.
const RETRY_AFTER: chrono::TimeDelta = chrono::TimeDelta::hours(6);

/// İndirme için süre sınırı (yavaş bağlantıda MSI birkaç dakika sürebilir).
const DOWNLOAD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// Kurulmayı bekleyen yeni sürüm (tepsiye `Status.guncelleme` olarak gider) ve kişinin "şimdi kur" isteği.
#[derive(Default)]
pub struct Pending {
    surum: std::sync::Mutex<Option<String>>,
    now: tokio::sync::Notify,
}

impl Pending {
    pub fn set(&self, surum: Option<String>) {
        *self.surum.lock().expect("güncelleme kilidi") = surum;
    }

    pub fn version(&self) -> Option<String> {
        self.surum.lock().expect("güncelleme kilidi").clone()
    }

    /// "Şimdi güncelle": bekleyen sürüm varsa kurulum döngüsü uyandırılır.
    pub fn request_now(&self) {
        if self.version().is_some() {
            self.now.notify_one();
        }
    }

    pub async fn requested(&self) {
        self.now.notified().await;
    }
}

/// `packages/api/src/agent.ts` → AgentConfigResponse.guncelleme.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct UpdateOffer {
    pub surum: String,
    pub yol: String,
    pub sha256: String,
}

fn parse(v: &str) -> Option<[u64; 3]> {
    let mut it = v.split('.').map(|p| p.parse::<u64>().ok());
    let s = [it.next()??, it.next()??, it.next()??];
    it.next().is_none().then_some(s)
}

/// `offer` çalışan sürümden yeni mi (sayısal, parça parça). Tanınmayan sürüm hiç kurulmaz; eski sürüme
/// dönülmez (MSI de reddeder).
pub fn is_newer(offer: &str, current: &str) -> bool {
    matches!((parse(offer), parse(current)), (Some(a), Some(b)) if a > b)
}

/// İndirme adresi: sunucunun kök adresi + yol. Yol yalnızca aynı sunucunun /depo/ klasöründe olabilir.
pub fn download_url(server_url: &str, yol: &str) -> anyhow::Result<reqwest::Url> {
    let ok = yol.starts_with("/depo/")
        && yol.ends_with(".msi")
        && !yol.contains("..")
        && !yol.contains("//")
        && !yol.contains(['\\', '?', '#', '%']);
    anyhow::ensure!(ok, "güncelleme yolu geçersiz: {yol}");
    let base = reqwest::Url::parse(server_url).context("sunucu adresi geçersiz")?;
    Ok(base.join(yol)?)
}

/// Dosyayı `dest`e indirir ve SHA-256 özetini doğrular; uyuşmazsa dosya silinir. Önce `.part` adıyla
/// yazılır, doğrulanınca yerine taşınır.
pub async fn download_verified(http: &reqwest::Client, url: reqwest::Url, dest: &Path, sha256: &str) -> anyhow::Result<()> {
    use tokio::io::AsyncWriteExt;
    let part = dest.with_extension("part");
    let mut res = http
        .get(url.clone())
        .timeout(DOWNLOAD_TIMEOUT)
        .send()
        .await
        .with_context(|| format!("{url} indirilemedi"))?;
    anyhow::ensure!(res.status().is_success(), "{url} indirilemedi ({})", res.status());
    let mut file = tokio::fs::File::create(&part).await.with_context(|| format!("{} oluşturulamadı", part.display()))?;
    let mut hasher = Sha256::new();
    let result: anyhow::Result<()> = async {
        while let Some(chunk) = res.chunk().await.context("indirme yarıda kesildi")? {
            hasher.update(&chunk);
            file.write_all(&chunk).await?;
        }
        file.flush().await?;
        file.sync_all().await?;
        Ok(())
    }
    .await;
    drop(file);
    let digest: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
    let checked = result.and_then(|()| {
        anyhow::ensure!(digest.eq_ignore_ascii_case(sha256), "SHA-256 uyuşmuyor: beklenen {sha256}, inen {digest}");
        Ok(())
    });
    if let Err(e) = checked {
        let _ = tokio::fs::remove_file(&part).await;
        return Err(e);
    }
    tokio::fs::rename(&part, dest).await.with_context(|| format!("{} taşınamadı", dest.display()))?;
    Ok(())
}

/// Son kurulum denemesi: başarısız kurulum her saat yinelenmesin.
#[derive(Debug, Serialize, Deserialize)]
struct Attempt {
    surum: String,
    zaman: DateTime<Utc>,
}

fn attempt_path(dir: &Path) -> PathBuf {
    dir.join("deneme.json")
}

fn recently_tried(dir: &Path, surum: &str, now: DateTime<Utc>) -> bool {
    std::fs::read(attempt_path(dir))
        .ok()
        .and_then(|b| serde_json::from_slice::<Attempt>(&b).ok())
        .is_some_and(|a| a.surum == surum && now - a.zaman < RETRY_AFTER)
}

fn record_attempt(dir: &Path, surum: &str, now: DateTime<Utc>) -> anyhow::Result<()> {
    let body = serde_json::to_vec(&Attempt { surum: surum.to_owned(), zaman: now })?;
    std::fs::write(attempt_path(dir), body)?;
    Ok(())
}

/// Eski indirmeleri siler: `keep` sürümü dışındaki MSI, yarım dosya ve kurulum günlükleri.
fn cleanup(dir: &Path, keep: &str) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let kept = [format!("gtts-agent-{keep}.msi"), format!("msiexec-{keep}.log")];
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let old = (name.ends_with(".msi") || name.ends_with(".part") || name.ends_with(".log")) && !kept.contains(&name);
        if old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// Ayar yenilemesinden sonra çağrılır: duyurulan sürüm yeniyse indirip kurulumu başlatır. Kurulum
/// servisi durdurduğu için başarılı olursa bu süreç kısa süre içinde kapanır.
#[cfg(windows)]
pub async fn apply(http: &reqwest::Client, server_url: &str, state_root: &Path, offer: &UpdateOffer) -> anyhow::Result<()> {
    let dir = state_root.join("guncelleme");
    if !is_newer(&offer.surum, VERSION) {
        cleanup(&dir, VERSION);
        return Ok(());
    }
    let now = Utc::now();
    if recently_tried(&dir, &offer.surum, now) {
        return Ok(());
    }
    std::fs::create_dir_all(&dir).with_context(|| format!("{} oluşturulamadı", dir.display()))?;
    record_attempt(&dir, &offer.surum, now)?;
    cleanup(&dir, &offer.surum);

    let url = download_url(server_url, &offer.yol)?;
    let msi = dir.join(format!("gtts-agent-{}.msi", offer.surum));
    tracing::info!(simdiki = VERSION, yeni = %offer.surum, %url, "yeni ajan sürümü indiriliyor");
    download_verified(http, url, &msi, &offer.sha256).await?;

    let log = dir.join(format!("msiexec-{}.log", offer.surum));
    tokio::task::spawn_blocking(move || install(&msi, &log)).await??;
    tracing::info!(yeni = %offer.surum, "güncelleme kurulumu başladı; servis yeniden başlatılacak");
    Ok(())
}

/// MSI'ın imzacısını denetler ve sessiz kurulumu ajandan bağımsız başlatır (`log`: msiexec günlüğü).
#[cfg(windows)]
pub fn install(msi: &Path, log: &Path) -> anyhow::Result<()> {
    windows::check_signer(msi)?;
    windows::launch_msiexec(msi, log)
}

#[cfg(windows)]
mod windows {
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    use anyhow::Context;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

    fn system32() -> PathBuf {
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        PathBuf::from(root).join("System32")
    }

    /// Geçerli Authenticode imzasının imzacısı (Subject); imza yoksa ya da bu bilgisayarda güvenilir
    /// değilse None. Dosya yolu komut satırına değil ortam değişkeniyle verilir.
    fn signer(path: &Path) -> anyhow::Result<Option<String>> {
        let ps = system32().join("WindowsPowerShell\\v1.0\\powershell.exe");
        let out = Command::new(ps)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                "$s = Get-AuthenticodeSignature -LiteralPath $env:GTTS_IMZA_DOSYASI; \
                 if ($s.Status -eq 'Valid') { [Console]::Out.Write($s.SignerCertificate.Subject) }",
            ])
            .env("GTTS_IMZA_DOSYASI", path)
            // PowerShell 7'den başlatılınca (elle, CI) onun modül yolu Windows PowerShell 5.1'e geçer ve
            // 5.1 güvenlik modülünü yükleyemez; değişken yokken 5.1 kendi varsayılan yolunu kullanır.
            .env_remove("PSModulePath")
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .context("imza denetimi çalıştırılamadı")?;
        anyhow::ensure!(out.status.success(), "imza denetimi başarısız: {}", String::from_utf8_lossy(&out.stderr));
        let subject = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        Ok((!subject.is_empty()).then_some(subject))
    }

    /// Çalışan ajan geçerli bir imzayla imzalıysa MSI aynı imzacıdan olmalı: sunucu ele geçirilse bile
    /// şirket sertifikasıyla imzalanmamış paket kurulmaz. Ajan imzasızsa ya da deneme sertifikasıyla
    /// imzalıysa (bu bilgisayarda güvenilir değil) yalnızca SHA-256 doğrulaması geçerlidir.
    pub fn check_signer(msi: &Path) -> anyhow::Result<()> {
        let exe = std::env::current_exe().context("ajanın yolu bulunamadı")?;
        match signer(&exe)? {
            None => {
                tracing::info!("ajan güvenilir bir sertifikayla imzalı değil; MSI yalnızca SHA-256 ile doğrulandı");
                Ok(())
            }
            Some(own) => {
                let theirs = signer(msi)?;
                anyhow::ensure!(
                    theirs.as_deref() == Some(own.as_str()),
                    "MSI imzası ajanınkiyle uyuşmuyor (ajan: {own}, MSI: {})",
                    theirs.as_deref().unwrap_or("geçerli imza yok")
                );
                Ok(())
            }
        }
    }

    /// msiexec ajandan bağımsız başlatılır: kurulum servisi (bu süreci) durdururken kendisi sürmeli.
    pub fn launch_msiexec(msi: &Path, log: &Path) -> anyhow::Result<()> {
        let build = || {
            let mut c = Command::new(system32().join("msiexec.exe"));
            c.arg("/i").arg(msi).args(["/qn", "/norestart", "/l*v"]).arg(log);
            c
        };
        let flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW;
        match build().creation_flags(flags | CREATE_BREAKAWAY_FROM_JOB).spawn() {
            Ok(_) => Ok(()),
            // Servis bir iş nesnesindeyse ve ayrılmaya izin yoksa ayrılmadan başlatılır.
            Err(_) => build().creation_flags(flags).spawn().map(|_| ()).context("msiexec başlatılamadı"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{method, path},
    };

    #[test]
    fn surum_karsilastirma() {
        assert!(is_newer("0.1.42", "0.1.40"));
        assert!(is_newer("0.2.0", "0.1.999"));
        assert!(is_newer("0.1.10", "0.1.9"));
        assert!(!is_newer("0.1.40", "0.1.40"));
        assert!(!is_newer("0.1.39", "0.1.40"));
        assert!(!is_newer("son", "0.1.0"));
        assert!(!is_newer("0.1.42", "0.1"));
        assert!(!is_newer("0.1.42.1", "0.1.0"));
    }

    #[test]
    fn indirme_adresi_yalnizca_depo() {
        let u = download_url("https://gtts.example.com/api/v1", "/depo/windows/gtts-agent.msi").unwrap();
        assert_eq!(u.as_str(), "https://gtts.example.com/depo/windows/gtts-agent.msi");
        let u = download_url("http://localhost:8443/api/v1/", "/depo/windows/a.msi").unwrap();
        assert_eq!(u.as_str(), "http://localhost:8443/depo/windows/a.msi");
        for kotu in [
            "/api/v1/agent/config",
            "/depo/../api/x.msi",
            "//kotu.example.com/depo/x.msi",
            "https://kotu.example.com/depo/x.msi",
            "/depo/windows/x.exe",
            "/depo/windows/x.msi?y",
            "/depo/%2e%2e/x.msi",
        ] {
            assert!(download_url("https://gtts.example.com/api/v1", kotu).is_err(), "{kotu}");
        }
    }

    #[test]
    fn basarisiz_deneme_alti_saat_beklenir() {
        let dir = tempfile::tempdir().unwrap();
        let t0 = Utc::now();
        assert!(!recently_tried(dir.path(), "0.1.42", t0));
        record_attempt(dir.path(), "0.1.42", t0).unwrap();
        assert!(recently_tried(dir.path(), "0.1.42", t0 + chrono::TimeDelta::hours(5)));
        assert!(!recently_tried(dir.path(), "0.1.42", t0 + chrono::TimeDelta::hours(7)));
        assert!(!recently_tried(dir.path(), "0.1.43", t0));
    }

    #[test]
    fn eski_indirmeler_silinir() {
        let dir = tempfile::tempdir().unwrap();
        for f in [
            "gtts-agent-0.1.40.msi",
            "gtts-agent-0.1.41.part",
            "msiexec-0.1.40.log",
            "gtts-agent-0.1.420.msi",
            "gtts-agent-0.1.42.msi",
            "msiexec-0.1.42.log",
            "deneme.json",
        ] {
            std::fs::write(dir.path().join(f), b"x").unwrap();
        }
        cleanup(dir.path(), "0.1.42");
        let mut kalan: Vec<_> = std::fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        kalan.sort();
        assert_eq!(kalan, ["deneme.json", "gtts-agent-0.1.42.msi", "msiexec-0.1.42.log"]);
    }

    #[tokio::test]
    async fn indirilen_dosya_ozetle_dogrulanir() {
        let server = MockServer::start().await;
        let body = b"MSI icerigi".to_vec();
        let sha: String = Sha256::digest(&body).iter().map(|b| format!("{b:02x}")).collect();
        Mock::given(method("GET"))
            .and(path("/depo/windows/gtts-agent.msi"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(body.clone()))
            .mount(&server)
            .await;
        let http = reqwest::Client::new();
        let url = download_url(&format!("{}/api/v1", server.uri()), "/depo/windows/gtts-agent.msi").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("gtts-agent-0.1.42.msi");

        download_verified(&http, url.clone(), &dest, &sha).await.unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), body);

        let bozuk = dir.path().join("gtts-agent-0.1.43.msi");
        let e = download_verified(&http, url.clone(), &bozuk, &"0".repeat(64)).await.unwrap_err();
        assert!(e.to_string().contains("SHA-256"), "{e}");
        assert!(!bozuk.exists());
        assert!(!bozuk.with_extension("part").exists());

        let yok = download_url(&server.uri(), "/depo/windows/yok.msi").unwrap();
        assert!(download_verified(&http, yok, &dir.path().join("y.msi"), &sha).await.is_err());
    }
}
