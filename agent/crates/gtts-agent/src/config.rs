use std::{path::PathBuf, time::Duration};

use anyhow::{Context, bail};
use uuid::Uuid;

/// Ajan yapılandırması. Pilotta ortam değişkenlerinden okunur; kayıt akışı
/// (`/agent/register`, OAuth2 cihaz akışı) gelince cihaz kimliği oradan alınacak.
#[derive(Debug, Clone)]
pub struct Config {
    /// Zaman Servisi taban adresi, ör. https://gtts.example.com/api/v1
    pub server_url: String,
    pub device_id: Uuid,
    pub queue_path: PathBuf,
    pub flush_interval: Duration,
}

impl Config {
    pub fn from_env() -> anyhow::Result<Self> {
        let server_url = std::env::var("GTTS_SERVER_URL").context("GTTS_SERVER_URL tanımlı değil")?;
        if !server_url.starts_with("https://") && !server_url.starts_with("http://localhost") {
            bail!("GTTS_SERVER_URL https olmalı (yalnızca localhost için http kabul edilir)");
        }
        let device_id = std::env::var("GTTS_DEVICE_ID")
            .context("GTTS_DEVICE_ID tanımlı değil")?
            .parse()
            .context("GTTS_DEVICE_ID geçerli bir UUID değil")?;
        let queue_path = std::env::var_os("GTTS_QUEUE_PATH")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("gtts-queue.db"));
        let flush_secs = std::env::var("GTTS_FLUSH_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(30);

        Ok(Self {
            server_url: server_url.trim_end_matches('/').to_owned(),
            device_id,
            queue_path,
            flush_interval: Duration::from_secs(flush_secs),
        })
    }
}
