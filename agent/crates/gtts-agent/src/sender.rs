use std::sync::{Arc, Mutex};

use anyhow::{Context, bail};
use chrono::Local;
use gtts_agent_core::{
    MAX_BATCH,
    event::{EventsRequest, EventsResponse},
    queue::Queue,
};
use uuid::Uuid;

use crate::config::Config;

/// Kuyruktaki olayları Zaman Servisine toplu gönderir.
///
/// TODO(1. aşama): mTLS cihaz sertifikası ve OIDC erişim token'ı.
pub struct Sender {
    http: reqwest::Client,
    url: String,
    device_id: Uuid,
}

impl Sender {
    pub fn new(config: &Config) -> anyhow::Result<Self> {
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(20))
            .user_agent(concat!("gtts-agent/", env!("CARGO_PKG_VERSION")))
            .build()
            .context("HTTP istemcisi kurulamadı")?;
        Ok(Self { http, url: format!("{}/agent/events", config.server_url), device_id: config.device_id })
    }

    /// Kuyruk boşalana kadar 500'lük gruplar halinde gönderir.
    pub async fn flush(&self, queue: &Arc<Mutex<Queue>>) -> anyhow::Result<()> {
        loop {
            let pending = queue.lock().expect("kuyruk kilidi").peek(MAX_BATCH)?;
            if pending.is_empty() {
                return Ok(());
            }
            let events: Vec<_> = pending.iter().map(|p| p.event.clone()).collect();
            let body = EventsRequest {
                device_id: self.device_id,
                gonderim_zamani: Local::now().fixed_offset(),
                // TODO: ağ geçidi MAC adresi (kişisel cihazda yalnızca mesai saatinde).
                ag_gecidi_mac: None,
                events: &events,
            };

            let res = self.http.post(&self.url).json(&body).send().await.context("sunucuya ulaşılamadı")?;
            let status = res.status();
            if status != reqwest::StatusCode::ACCEPTED {
                let text = res.text().await.unwrap_or_default();
                bail!("sunucu {status} döndü: {text}");
            }
            let resp: EventsResponse = res.json().await.context("sunucu yanıtı okunamadı")?;

            let rowids: Vec<i64> = pending.iter().map(|p| p.rowid).collect();
            queue.lock().expect("kuyruk kilidi").ack(&rowids)?;
            tracing::debug!(kabul = resp.kabul, tekrar = resp.tekrar, "olaylar gönderildi");
            if resp.saat_sapmasi {
                tracing::warn!("cihaz saati sunucudan 2 dakikadan fazla sapmış");
            }
            for aralik in &resp.siniflandir {
                // TODO: kullanıcı sürecine ilet → mola sınıflandırma penceresi.
                tracing::info!(baslangic = %aralik.baslangic, bitis = %aralik.bitis, "mola penceresi gerekli");
            }
        }
    }
}
