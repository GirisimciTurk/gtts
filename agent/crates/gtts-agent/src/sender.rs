use std::sync::{Arc, Mutex};

use anyhow::Context;
use chrono::Local;
use gtts_agent_core::{
    MAX_BATCH,
    event::{EventsRequest, EventsResponse},
    queue::Queue,
};
use reqwest::StatusCode;
use uuid::Uuid;

use crate::oauth::{TokenError, TokenManager};

#[derive(Debug, thiserror::Error)]
pub enum SendError {
    /// Sunucu cihazı ya da çalışanı tanımıyor/devre dışı bıraktı; olaylar kuyrukta bekler.
    #[error("sunucu cihazı reddetti ({0}): {1}")]
    Rejected(StatusCode, String),
    #[error(transparent)]
    Token(#[from] TokenError),
    #[error("{0:#}")]
    Other(#[from] anyhow::Error),
}

/// Kuyruktaki olayları Zaman Servisine toplu gönderir. Bağlantı cihaz sertifikasıyla (mTLS)
/// kurulur ve her istek CRM erişim token'ını taşır.
pub struct Sender {
    http: reqwest::Client,
    url: String,
    device_id: Uuid,
    tokens: Arc<TokenManager>,
}

impl Sender {
    pub fn new(http: reqwest::Client, server_url: &str, device_id: Uuid, tokens: Arc<TokenManager>) -> Self {
        Self { http, url: format!("{server_url}/agent/events"), device_id, tokens }
    }

    async fn post(&self, body: &EventsRequest<'_>) -> Result<reqwest::Response, SendError> {
        // Token sunucuda reddedilirse (ör. CRM'de iptal) bir kez yenileyip tekrar dener.
        for attempt in 0..2 {
            let token = self.tokens.access_token().await?;
            let res = self.http.post(&self.url).bearer_auth(token).json(body).send().await.context("sunucuya ulaşılamadı")?;
            if res.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                self.tokens.invalidate().await;
                continue;
            }
            return Ok(res);
        }
        unreachable!("döngü en fazla iki kez döner")
    }

    /// Kuyruk boşalana kadar 500'lük gruplar halinde gönderir.
    pub async fn flush(&self, queue: &Arc<Mutex<Queue>>) -> Result<(), SendError> {
        loop {
            let pending = queue.lock().expect("kuyruk kilidi").peek(MAX_BATCH).map_err(anyhow::Error::from)?;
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

            let res = self.post(&body).await?;
            let status = res.status();
            if status != StatusCode::ACCEPTED {
                let text = res.text().await.unwrap_or_default();
                return Err(match status {
                    StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => SendError::Rejected(status, text),
                    _ => anyhow::anyhow!("sunucu {status} döndü: {text}").into(),
                });
            }
            let resp: EventsResponse = res.json().await.context("sunucu yanıtı okunamadı")?;

            let rowids: Vec<i64> = pending.iter().map(|p| p.rowid).collect();
            queue.lock().expect("kuyruk kilidi").ack(&rowids).map_err(anyhow::Error::from)?;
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
