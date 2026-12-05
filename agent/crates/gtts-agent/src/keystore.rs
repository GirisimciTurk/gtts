//! Gizli anahtarların saklanması: kuyruk anahtarı ve cihazın özel anahtarı.
//!
//! Linux (sistem servisi, root, systemd ≥ 254): anahtar `systemd-creds encrypt` ile şifrelenip
//! `/etc/credstore.encrypted/` altına yazılır (TPM2 varsa ona, yoksa makinenin kimlik bilgisi
//! anahtarına bağlı). Servis birimi `ImportCredential=gtts-*` ile başlarken systemd çözer ve
//! `$CREDENTIALS_DIRECTORY` altında yalnızca bu servise açar; düz anahtar diske yazılmaz.
//! Bu mümkün değilse (geliştirme, eski systemd) anahtar durum klasöründe 0600 izinli dosyada durur.
//! Windows: DPAPI (makine kapsamı) ile şifrelenip durum klasörüne `<dosya>.dpapi` olarak yazılır;
//! klasör (ProgramData\GTTS) yalnızca SYSTEM ve yöneticilere açıktır (kurulum ayarlar).
//! TODO: macOS System keychain.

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
fn store_protected(state_dir: &Path, name: &str, file_name: &str, secret: &[u8]) -> bool {
    #[cfg(windows)]
    {
        let _ = name;
        dpapi::protect(secret).is_some_and(|blob| write_private(&state_dir.join(format!("{file_name}.dpapi")), &blob).is_ok())
    }
    #[cfg(not(windows))]
    {
        let _ = (state_dir, file_name);
        store_protected_unix(name, secret)
    }
}

#[cfg(not(windows))]
fn store_protected_unix(name: &str, secret: &[u8]) -> bool {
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
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        let _ = (name, secret);
        false
    }
}

/// Windows DPAPI (makine kapsamı): yalnızca bu bilgisayarda çözülebilir.
#[cfg(windows)]
mod dpapi {
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{CRYPT_INTEGER_BLOB, CRYPTPROTECT_LOCAL_MACHINE, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData},
    };

    fn run(data: &[u8], protect: bool) -> Option<Vec<u8>> {
        let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr().cast_mut() };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let flags = CRYPTPROTECT_LOCAL_MACHINE | CRYPTPROTECT_UI_FORBIDDEN;
        // SAFETY: giriş tamponu çağrı süresince geçerli; çıkış LocalFree ile bırakılır.
        unsafe {
            let ok = if protect {
                CryptProtectData(&input, std::ptr::null(), std::ptr::null(), std::ptr::null(), std::ptr::null(), flags, &mut out)
            } else {
                CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), flags, &mut out)
            };
            if ok == 0 || out.pbData.is_null() {
                return None;
            }
            let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
            LocalFree(out.pbData.cast());
            Some(bytes)
        }
    }

    pub fn protect(data: &[u8]) -> Option<Vec<u8>> {
        run(data, true)
    }

    pub fn unprotect(data: &[u8]) -> Option<Vec<u8>> {
        run(data, false)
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
    if store_protected(state_dir, name, file_name, secret) {
        let _ = std::fs::remove_file(&file);
        Ok(())
    } else {
        // Eski korumalı kopya kalırsa önce o okunurdu (Windows'ta DPAPI dosyası düz dosyadan önce gelir).
        #[cfg(windows)]
        let _ = std::fs::remove_file(state_dir.join(format!("{file_name}.dpapi")));
        write_private(&file, secret)
    }
}

/// Gizliyi okur: Windows'ta önce DPAPI; sonra düz dosya, en son systemd kimlik bilgisi.
///
/// Düz dosya varsa kimlik bilgisinden yenidir: korumalı depoya yazılınca dosya silinir, sertleştirilmiş
/// servis ise (sertifika yenilemesi) `/etc/credstore.encrypted`'a yazamadığı için yeni anahtarı dosyaya
/// yazar. Önce kimlik bilgisi okunsaydı yenilemeden sonra eski anahtar yeni sertifikayla eşleşir, ajan bir
/// daha açılamazdı.
pub fn load_secret(state_dir: &Path, name: &str, file_name: &str) -> Option<Vec<u8>> {
    #[cfg(windows)]
    if let Some(secret) = std::fs::read(state_dir.join(format!("{file_name}.dpapi"))).ok().and_then(|b| dpapi::unprotect(&b)) {
        return Some(secret);
    }
    std::fs::read(state_dir.join(file_name)).ok().or_else(|| read_credential(name))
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
