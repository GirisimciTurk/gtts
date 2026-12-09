//! Cihaz kimliği: kayıtta üretilen anahtar, sunucunun imzaladığı sertifika ve CRM token'ları.
//!
//! Durum klasöründeki dosyalar:
//!
//! | Dosya             | İçerik                                         | İzin |
//! |-------------------|------------------------------------------------|------|
//! | `device.json`     | Cihaz kimliği, sahiplik, sertifika bitişi      | 0644 |
//! | `device-key.pem`  | Cihazın özel anahtarı (ECDSA P-256, PKCS#8); Linux'ta mümkünse systemd kimlik bilgisi deposunda (bkz. keystore) | 0600 |
//! | `device-cert.pem` | Cihaz CA'sının imzaladığı istemci sertifikası  | 0644 |
//! | `tokens.json`     | CRM yenileme ve erişim token'ları              | 0600 |
//! | `config.json`     | Son alınan ajan ayarları (`/agent/config`)     | 0644 |
//!
//! Özel anahtar cihazdan hiç çıkmaz.

use std::{
    io::Write,
    path::{Path, PathBuf},
};

use anyhow::{Context, bail};
use chrono::{DateTime, Utc};
use gtts_agent_core::settings::AgentSettings;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DeviceInfo {
    pub device_id: Uuid,
    pub sahiplik: String,
    pub ofis_id: Option<i64>,
    pub sertifika_bitis: DateTime<Utc>,
    pub kayit_zamani: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Tokens {
    pub refresh_token: String,
    pub access_token: Option<String>,
    pub access_expires: Option<DateTime<Utc>>,
}

pub struct StateDir {
    root: PathBuf,
}

/// Yenilemede anahtar yazılana kadar yeni sertifikanın adı.
const PENDING_CERT: &str = "device-cert.pem.yeni";

/// Dosyayı önce geçici bir ada yazar, sonra yerine taşır; yarım yazılmış dosya kalmaz.
pub(crate) fn write_atomic(path: &Path, data: &[u8], secret: bool) -> anyhow::Result<()> {
    let tmp = path.with_extension("tmp");
    {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(if secret { 0o600 } else { 0o644 });
        }
        #[cfg(not(unix))]
        let _ = secret; // Windows/macOS: ProgramData ve /Library izinleri kurulum paketinde ayarlanır.
        let mut f = opts.open(&tmp).with_context(|| format!("{} yazılamadı", tmp.display()))?;
        f.write_all(data)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path).with_context(|| format!("{} yazılamadı", path.display()))?;
    Ok(())
}

impl StateDir {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn create(&self) -> anyhow::Result<()> {
        std::fs::create_dir_all(&self.root).with_context(|| format!("{} oluşturulamadı", self.root.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.root, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }

    fn path(&self, name: &str) -> PathBuf {
        self.root.join(name)
    }

    fn read_json<T: DeserializeOwned>(&self, name: &str) -> anyhow::Result<Option<T>> {
        let p = self.path(name);
        match std::fs::read(&p) {
            Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes).with_context(|| format!("{} bozuk", p.display()))?)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e).with_context(|| format!("{} okunamadı", p.display())),
        }
    }

    pub fn is_registered(&self) -> bool {
        self.path("device.json").exists()
    }

    /// Kaydı yazar: önce anahtar ve sertifika, en son device.json (kayıt tamamlandı işareti).
    pub fn save_registration(&self, info: &DeviceInfo, key_pem: &str, cert_pem: &str, tokens: &Tokens) -> anyhow::Result<()> {
        self.create()?;
        crate::keystore::store_secret(&self.root, crate::keystore::CRED_DEVICE, "device-key.pem", key_pem.as_bytes())?;
        write_atomic(&self.path("device-cert.pem"), cert_pem.as_bytes(), false)?;
        self.save_tokens(tokens)?;
        write_atomic(&self.path("device.json"), &serde_json::to_vec_pretty(info)?, false)
    }

    /// Yenilenen sertifikayı ve yeni anahtarı yazar. Anahtar ile sertifika iki ayrı yazmadır; arada süreç
    /// kesilirse (kapanış, güncelleme, elektrik) anahtar ile sertifika uyuşmaz ve TLS istemcisi kurulamaz.
    /// Bu yüzden yeni sertifika önce `device-cert.pem.yeni` adıyla yazılır, sonra anahtar, en son sertifika
    /// yerine taşınır. Yarıda kalan yenilemeyi açılış tamamlar ya da geri alır (`pending_identity_pem`).
    pub fn save_renewal(&self, info: &DeviceInfo, key_pem: &str, cert_pem: &str) -> anyhow::Result<()> {
        let pending = self.path(PENDING_CERT);
        write_atomic(&pending, cert_pem.as_bytes(), false)?;
        crate::keystore::store_secret(&self.root, crate::keystore::CRED_DEVICE, "device-key.pem", key_pem.as_bytes())?;
        std::fs::rename(&pending, self.path("device-cert.pem")).context("yeni sertifika yerine taşınamadı")?;
        write_atomic(&self.path("device.json"), &serde_json::to_vec_pretty(info)?, false)
    }

    /// Yarıda kalmış bir sertifika yenilemesi varsa yeni sertifika + mevcut anahtar (eşleşip eşleşmediğine
    /// TLS istemcisi kurulurken bakılır).
    pub fn pending_identity_pem(&self) -> Option<Vec<u8>> {
        let mut pem = std::fs::read(self.path(PENDING_CERT)).ok()?;
        pem.extend(crate::keystore::load_secret(&self.root, crate::keystore::CRED_DEVICE, "device-key.pem")?);
        Some(pem)
    }

    /// Yarıda kalan yenileme: anahtar yazılmıştı, yeni sertifika yerine taşınır.
    pub fn commit_pending_cert(&self) -> anyhow::Result<()> {
        std::fs::rename(self.path(PENDING_CERT), self.path("device-cert.pem")).context("yeni sertifika yerine taşınamadı")
    }

    /// Yarıda kalan yenileme: anahtar yazılamamıştı, eski çift geçerli; yeni sertifika silinir.
    pub fn discard_pending_cert(&self) {
        let _ = std::fs::remove_file(self.path(PENDING_CERT));
    }

    pub fn load_device(&self) -> anyhow::Result<DeviceInfo> {
        match self.read_json("device.json")? {
            Some(d) => Ok(d),
            None => bail!("cihaz kayıtlı değil; önce `gtts-agent register` çalıştırın"),
        }
    }

    /// İstemci kimliği: sertifika + özel anahtar (reqwest `Identity::from_pem` biçimi).
    pub fn identity_pem(&self) -> anyhow::Result<Vec<u8>> {
        let mut pem = std::fs::read(self.path("device-cert.pem")).context("device-cert.pem okunamadı")?;
        pem.extend(
            crate::keystore::load_secret(&self.root, crate::keystore::CRED_DEVICE, "device-key.pem")
                .context("cihaz anahtarı okunamadı (device-key.pem ya da gtts-device-key kimlik bilgisi)")?,
        );
        Ok(pem)
    }

    pub fn load_tokens(&self) -> anyhow::Result<Option<Tokens>> {
        self.read_json("tokens.json")
    }

    pub fn save_tokens(&self, tokens: &Tokens) -> anyhow::Result<()> {
        write_atomic(&self.path("tokens.json"), &serde_json::to_vec(tokens)?, true)
    }

    /// Uzaktan silme: bu bilgisayardaki SyncHUB kimliğini siler. Önce `device.json` (kayıt işareti) gider;
    /// silme yarıda kalsa bile ajan kayıtsız sayılır ve yeniden başlamaz. Sonra sertifika, token'lar,
    /// ayarlar, anahtarlar (düz dosya ya da DPAPI) ve gönderilmemiş olay kuyruğu. Linux'ta systemd kimlik
    /// bilgisi deposundaki şifreli anahtarlar (/etc/credstore.encrypted) sertleştirilmiş servisten
    /// silinemez; sertifika olmadan işe yaramazlar, yeniden kayıtta üzerlerine yazılır.
    ///
    /// Windows'ta açık kuyruk veritabanı (`queue.db*`) silinemez. Çağıran kuyruğu önceden boşaltır; kuyruğun
    /// anahtarı da burada silindiyse kalan dosya okunamaz ve yeni kayıt onu yeni anahtarla kullanır. Bu
    /// durumda kuyruk dosyaları kalanlara sayılmaz (yönetici ekranına boşuna hata düşmesin).
    pub fn wipe(&self) -> Vec<String> {
        let mut kalan = Vec::new();
        let names = [
            "device.json",
            "tokens.json",
            "device-cert.pem",
            PENDING_CERT,
            "config.json",
            crate::accounts::FILE,
            "device-key.pem",
            "device-key.pem.dpapi",
            "queue.key",
            "queue.key.dpapi",
            "queue.db",
            "queue.db-wal",
            "queue.db-shm",
        ];
        for name in names {
            match std::fs::remove_file(self.path(name)) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                // Anahtar dosyaları listede kuyruktan önce gelir: buraya gelindiğinde silinip silinmedikleri bellidir.
                Err(e) if name.starts_with("queue.db") && !kalan.iter().any(|k: &String| k.starts_with("queue.key")) => {
                    tracing::info!(dosya = name, error = %e, "kuyruk dosyası kullanımda; boşaltıldı ve anahtarı silindi, yeni kayıtla yeniden kullanılır");
                }
                Err(e) => {
                    tracing::warn!(dosya = name, error = %e, "silinemedi");
                    kalan.push(name.to_owned());
                }
            }
        }
        kalan
    }

    pub fn load_settings(&self) -> anyhow::Result<Option<AgentSettings>> {
        self.read_json("config.json")
    }

    pub fn save_settings(&self, settings: &AgentSettings) -> anyhow::Result<()> {
        write_atomic(&self.path("config.json"), &serde_json::to_vec_pretty(settings)?, false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kayit_yazilir_ve_okunur() {
        let dir = tempfile::tempdir().unwrap();
        let state = StateDir::new(dir.path().join("gtts"));
        assert!(!state.is_registered());
        assert!(state.load_device().is_err());

        let info = DeviceInfo {
            device_id: Uuid::new_v4(),
            sahiplik: "SIRKET".into(),
            ofis_id: Some(1),
            sertifika_bitis: Utc::now(),
            kayit_zamani: Utc::now(),
        };
        let tokens = Tokens { refresh_token: "r".into(), access_token: None, access_expires: None };
        state.save_registration(&info, "KEY", "CERT", &tokens).unwrap();

        assert!(state.is_registered());
        assert_eq!(state.load_device().unwrap(), info);
        assert_eq!(state.load_tokens().unwrap(), Some(tokens.clone()));
        assert_eq!(state.identity_pem().unwrap(), b"CERTKEY");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join("gtts/device-key.pem")).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn uzaktan_silmede_kimlik_ve_kuyruk_silinir() {
        let dir = tempfile::tempdir().unwrap();
        let state = StateDir::new(dir.path().join("gtts"));
        let info = DeviceInfo {
            device_id: Uuid::new_v4(),
            sahiplik: "SIRKET".into(),
            ofis_id: None,
            sertifika_bitis: Utc::now(),
            kayit_zamani: Utc::now(),
        };
        let tokens = Tokens { refresh_token: "r".into(), access_token: None, access_expires: None };
        state.save_registration(&info, "KEY", "CERT", &tokens).unwrap();
        std::fs::write(dir.path().join("gtts/queue.db"), b"q").unwrap();
        std::fs::write(dir.path().join("gtts/baska.txt"), b"x").unwrap();

        assert!(state.wipe().is_empty());
        assert!(!state.is_registered());
        assert_eq!(state.load_tokens().unwrap(), None);
        assert!(state.identity_pem().is_err());
        assert!(!dir.path().join("gtts/queue.db").exists());
        assert!(dir.path().join("gtts/baska.txt").exists(), "yalnızca SyncHUB kimlik dosyaları silinir");
    }

    #[test]
    fn silinemeyen_kuyruk_anahtari_silindiyse_kalan_sayilmaz() {
        // Windows'ta açık dosya silinemez; burada silinemeyen dosya yerine aynı adlı klasör kullanılır.
        let dir = tempfile::tempdir().unwrap();
        let state = StateDir::new(dir.path().join("gtts"));
        std::fs::create_dir_all(dir.path().join("gtts/queue.db")).unwrap();
        std::fs::write(dir.path().join("gtts/queue.key"), b"k").unwrap();
        assert!(state.wipe().is_empty(), "anahtarı silinen kuyruk okunamaz: hata sayılmaz");
        assert!(!dir.path().join("gtts/queue.key").exists());

        // Anahtar da silinemediyse kuyruk okunabilir kalır: ikisi de kalanlara yazılır.
        std::fs::create_dir_all(dir.path().join("gtts/queue.key")).unwrap();
        assert_eq!(state.wipe(), vec!["queue.key".to_owned(), "queue.db".to_owned()]);
    }
}
