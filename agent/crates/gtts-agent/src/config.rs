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
    #[cfg_attr(not(unix), allow(dead_code))]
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

impl Config {
    pub fn from_env() -> anyhow::Result<Self> {
        load_config_file();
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
