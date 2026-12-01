//! Gizli anahtarların saklanması: kuyruk anahtarı ve cihazın özel anahtarı.
//!
//! Linux (sistem servisi, root, systemd ≥ 254): anahtar `systemd-creds encrypt` ile şifrelenip
//! `/etc/credstore.encrypted/` altına yazılır (TPM2 varsa ona, yoksa makinenin kimlik bilgisi
//! anahtarına bağlı). Servis birimi `ImportCredential=gtts-*` ile başlarken systemd çözer ve
//! `$CREDENTIALS_DIRECTORY` altında yalnızca bu servise açar; düz anahtar diske yazılmaz.
//! Bu mümkün değilse (geliştirme, eski systemd) anahtar durum klasöründe 0600 izinli dosyada durur.
//! TODO: Windows DPAPI (makine kapsamı), macOS System keychain.

use std::path::{Path, PathBuf};

use anyhow::Context;
use gtts_agent_core::queue::QueueKey;

pub const CRED_QUEUE: &str = "gtts-queue-key";
pub const CRED_DEVICE: &str = "gtts-device-key";
#[cfg(target_os = "linux")]
const CREDSTORE: &str = "/etc/credstore.encrypted";

/// systemd'nin bu servise açtığı kimlik bilgisi.
fn read_credential(name: &str) -> Option<Vec<u8>> {
    let dir = std::env::var_os("CREDENTIALS_DIRECTORY")?;
    std::fs::read(PathBuf::from(dir).join(name)).ok()
}

/// Gizliyi işletim sisteminin deposuna yazar; başarılıysa true (düz dosya yazılmamalı).
fn store_protected(name: &str, secret: &[u8]) -> bool {
    #[cfg(target_os = "linux")]
    {
        // SAFETY: geteuid her zaman başarılıdır.
        if unsafe { libc::geteuid() } != 0 || !systemd_supports_import() {
            return false;
        }
        let _ = std::fs::create_dir_all(CREDSTORE);
        let out = PathBuf::from(CREDSTORE).join(name);
        let child = std::process::Command::new("systemd-creds")
            .args(["encrypt", &format!("--name={name}"), "-"])
            .arg(&out)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .spawn();
        let Ok(mut child) = child else { return false };
        if let Some(mut stdin) = child.stdin.take() {
            use std::io::Write;
            if stdin.write_all(secret).is_err() {
                return false;
            }
        }
        match child.wait_with_output() {
            Ok(o) if o.status.success() => {
                tracing::info!(kimlik = name, "gizli anahtar systemd kimlik bilgisi deposuna yazıldı");
                true
            }
            Ok(o) => {
                tracing::warn!(kimlik = name, hata = %String::from_utf8_lossy(&o.stderr), "systemd-creds başarısız; dosyaya yazılacak");
                false
            }
            Err(_) => false,
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (name, secret);
        false
    }
}

/// `ImportCredential=` systemd 254'te geldi; daha eskisinde depodaki anahtar servise açılmaz.
#[cfg(target_os = "linux")]
fn systemd_supports_import() -> bool {
    std::process::Command::new("systemctl")
        .arg("--version")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.split_whitespace().nth(1).and_then(|v| v.parse::<u32>().ok()))
        .is_some_and(|v| v >= 254)
}

fn write_private(path: &Path, data: &[u8]) -> anyhow::Result<()> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    use std::io::Write;
    opts.open(path)
        .and_then(|mut f| f.write_all(data).and_then(|_| f.sync_all()))
        .with_context(|| format!("{} yazılamadı", path.display()))
}

/// Gizliyi saklar: önce işletim sistemi deposu, olmazsa durum klasöründe 0600 dosya.
pub fn store_secret(state_dir: &Path, name: &str, file_name: &str, secret: &[u8]) -> anyhow::Result<()> {
    let file = state_dir.join(file_name);
    if store_protected(name, secret) {
        let _ = std::fs::remove_file(&file);
        Ok(())
    } else {
        write_private(&file, secret)
    }
}

/// Gizliyi okur: önce systemd kimlik bilgisi, sonra durum klasöründeki dosya.
pub fn load_secret(state_dir: &Path, name: &str, file_name: &str) -> Option<Vec<u8>> {
    read_credential(name).or_else(|| std::fs::read(state_dir.join(file_name)).ok())
}

/// Kuyruk anahtarı; yoksa üretilir ve saklanır. Anahtar kaybolursa eski kuyruk okunamaz: o satırlar
/// atılır, yeni anahtarla devam edilir (kuyruk `take_discarded` ile sayar).
pub fn queue_key(state_dir: &Path) -> anyhow::Result<QueueKey> {
    if let Some(key) = load_secret(state_dir, CRED_QUEUE, "queue.key").and_then(|b| QueueKey::from_bytes(&b)) {
        return Ok(key);
    }
    let key = QueueKey::generate();
    store_secret(state_dir, CRED_QUEUE, "queue.key", key.as_bytes())?;
    tracing::info!("yeni kuyruk anahtarı üretildi");
    Ok(key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anahtar_bir_kez_uretilir_sonra_ayni_okunur() {
        let dir = tempfile::tempdir().unwrap();
        let a = queue_key(dir.path()).unwrap();
        let b = queue_key(dir.path()).unwrap();
        assert_eq!(a.as_bytes(), b.as_bytes());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join("queue.key")).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }
}
