use std::{path::PathBuf, time::Duration};

use anyhow::{Context, bail};

/// Ajan yapılandırması (ortam değişkenleri). Cihaz kimliği, sertifika ve token'lar
/// kayıt sırasında durum klasörüne yazılır (bkz. `identity`).
#[derive(Debug, Clone)]
pub struct Config {
    /// Zaman Servisi taban adresi, ör. https://gtts.example.com/api/v1
    pub server_url: String,
    /// CRM'in OIDC yayıncısı; cihaz akışı ve token yenileme uçları buradan keşfedilir.
    pub crm_issuer: String,
    /// Kimlik, token ve kuyruk dosyalarının klasörü.
    pub state_dir: PathBuf,
    /// Yalnızca geliştirme: sunucu sertifikasını imzalayan ek kök CA (PEM).
    pub server_ca_file: Option<PathBuf>,
    pub flush_interval: Duration,
    /// Tepsi kanalının soket yolu; yoksa platform varsayılanı.
    pub socket_path: Option<PathBuf>,
}

/// Sistem servisi olarak çalışan ajanın varsayılan durum klasörü.
fn default_state_dir() -> PathBuf {
    if cfg!(target_os = "windows") {
        PathBuf::from(std::env::var_os("ProgramData").unwrap_or_else(|| "C:\\ProgramData".into())).join("GTTS")
    } else if cfg!(target_os = "macos") {
        PathBuf::from("/Library/Application Support/GTTS")
    } else {
        PathBuf::from("/var/lib/gtts-agent")
    }
}

fn require_https(name: &str, url: &str) -> anyhow::Result<String> {
    let local = url.starts_with("http://localhost") || url.starts_with("http://127.0.0.1");
    if !url.starts_with("https://") && !local {
        bail!("{name} https olmalı (yalnızca localhost için http kabul edilir)");
    }
    Ok(url.trim_end_matches('/').to_owned())
}

/// Kurulumun yapılandırma dosyası (KEY=VALUE satırları). Ortamda tanımlı değişken dosyadakini geçer.
fn default_config_file() -> PathBuf {
    if cfg!(target_os = "windows") {
        default_state_dir().join("agent.env")
    } else if cfg!(target_os = "macos") {
        PathBuf::from("/Library/Application Support/GTTS/agent.env")
    } else {
        PathBuf::from("/etc/gtts-agent/agent.env")
    }
}

/// Dosyadaki değişkenleri, ortamda yoksa ortama ekler (`sudo gtts-agent register` ek ayar gerektirmesin).
fn load_config_file() {
    let path = std::env::var_os("GTTS_CONFIG_FILE").map_or_else(default_config_file, PathBuf::from);
    let Ok(text) = std::fs::read_to_string(&path) else { return };
    for (key, value) in parse_env_file(&text) {
        if std::env::var_os(&key).is_none() {
            // SAFETY: yapılandırma, iş parçacıkları başlamadan önce main'in başında okunur.
            unsafe { std::env::set_var(key, value) };
        }
    }
}

fn parse_env_file(text: &str) -> Vec<(String, String)> {
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .filter_map(|l| l.split_once('='))
        .map(|(k, v)| (k.trim().to_owned(), v.trim().trim_matches('"').to_owned()))
        .filter(|(k, _)| k.starts_with("GTTS_") || k == "RUST_LOG")
        .collect()
}

/// Windows: MSI kurulumunun yazdığı ayarlar (`HKLM\SOFTWARE\GTTS`, grup ilkesiyle de dağıtılabilir).
/// Öncelik: ortam > agent.env > kayıt defteri.
#[cfg(windows)]
fn load_registry() {
    for (name, key) in [("ServerUrl", "GTTS_SERVER_URL"), ("CrmIssuer", "GTTS_CRM_ISSUER")] {
        if std::env::var_os(key).is_some() {
            continue;
        }
        if let Some(value) = registry::read_hklm_string("SOFTWARE\\GTTS", name).filter(|v| !v.trim().is_empty()) {
            // SAFETY: yapılandırma, iş parçacıkları başlamadan önce okunur.
            unsafe { std::env::set_var(key, value.trim()) };
        }
    }
}

#[cfg(windows)]
pub mod registry {
    use windows_sys::Win32::System::Registry::{
        HKEY_LOCAL_MACHINE, REG_SZ, RRF_RT_REG_SZ, RegDeleteKeyValueW, RegDeleteTreeW, RegGetValueW, RegSetKeyValueW,
    };

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// HKLM altındaki bir REG_SZ değeri; yoksa None.
    pub fn read_hklm_string(subkey: &str, name: &str) -> Option<String> {
        let (subkey, name) = (wide(subkey), wide(name));
        let mut len: u32 = 0;
        // SAFETY: işaretçiler bu çağrı boyunca yaşayan yerel tamponlara bakar.
        let rc = unsafe {
            RegGetValueW(HKEY_LOCAL_MACHINE, subkey.as_ptr(), name.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), std::ptr::null_mut(), &mut len)
        };
        if rc != 0 || len < 2 {
            return None;
        }
        let mut buf = vec![0u16; (len as usize).div_ceil(2)];
        // SAFETY: `buf` en az `len` bayttır.
        let rc = unsafe {
            RegGetValueW(HKEY_LOCAL_MACHINE, subkey.as_ptr(), name.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut len)
        };
        if rc != 0 {
            return None;
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Some(String::from_utf16_lossy(&buf[..end]))
    }

    /// HKLM altına REG_SZ değer yazar (anahtar yoksa oluşturulur).
    pub fn write_hklm_string(subkey: &str, name: &str, value: &str) -> std::io::Result<()> {
        let (subkey, name, value) = (wide(subkey), wide(name), wide(value));
        // SAFETY: dizeler sıfırla biter ve çağrı boyunca yaşar; boyut bayt cinsinden (sondaki NUL dahil).
        let rc = unsafe {
            RegSetKeyValueW(
                HKEY_LOCAL_MACHINE,
                subkey.as_ptr(),
                name.as_ptr(),
                REG_SZ,
                value.as_ptr().cast(),
                (value.len() * 2) as u32,
            )
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(std::io::Error::from_raw_os_error(rc as i32))
        }
    }

    /// HKLM altındaki bir değeri siler; yoksa bir şey yapmaz.
    pub fn delete_hklm_value(subkey: &str, name: &str) {
        let (subkey, name) = (wide(subkey), wide(name));
        // SAFETY: dizeler sıfırla biter.
        unsafe { RegDeleteKeyValueW(HKEY_LOCAL_MACHINE, subkey.as_ptr(), name.as_ptr()) };
    }

    /// HKLM altındaki bir anahtarı alt anahtarlarıyla siler; yoksa bir şey yapmaz.
    pub fn delete_hklm_key(subkey: &str) {
        let subkey = wide(subkey);
        // SAFETY: dize sıfırla biter.
        unsafe { RegDeleteTreeW(HKEY_LOCAL_MACHINE, subkey.as_ptr()) };
    }
}


impl Config {
    pub fn from_env() -> anyhow::Result<Self> {
        load_config_file();
        #[cfg(windows)]
        load_registry();
        let server_url = std::env::var("GTTS_SERVER_URL").context("GTTS_SERVER_URL tanımlı değil")?;
        let crm_issuer = std::env::var("GTTS_CRM_ISSUER").context("GTTS_CRM_ISSUER tanımlı değil")?;
        let state_dir = std::env::var_os("GTTS_STATE_DIR").map(PathBuf::from).unwrap_or_else(default_state_dir);
        let flush_secs = std::env::var("GTTS_FLUSH_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(30);

        Ok(Self {
            server_url: require_https("GTTS_SERVER_URL", &server_url)?,
            crm_issuer: require_https("GTTS_CRM_ISSUER", &crm_issuer)?,
            state_dir,
            server_ca_file: std::env::var_os("GTTS_SERVER_CA_FILE").map(PathBuf::from),
            flush_interval: Duration::from_secs(flush_secs),
            socket_path: std::env::var_os("GTTS_SOCKET").map(PathBuf::from),
        })
    }

    pub fn queue_path(&self) -> PathBuf {
        self.state_dir.join("queue.db")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_dosyasi_okunur() {
        let parsed = parse_env_file("# yorum\nGTTS_SERVER_URL=https://gtts.example.com/api/v1\n GTTS_CRM_ISSUER = \"https://crm\" \nPATH=/kotu\n\nbozuk satir");
        assert_eq!(
            parsed,
            vec![
                ("GTTS_SERVER_URL".into(), "https://gtts.example.com/api/v1".into()),
                ("GTTS_CRM_ISSUER".into(), "https://crm".into()),
            ]
        );
    }
}
