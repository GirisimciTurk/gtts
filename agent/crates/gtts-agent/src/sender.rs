use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use anyhow::Context;
use chrono::Local;
use gtts_agent_core::{
    MAX_BATCH,
    event::{EventsRequest, EventsResponse},
    queue::Queue,
};
use reqwest::StatusCode;
use uuid::Uuid;

use crate::{
    gate::Gate,
    oauth::{TokenError, TokenManager},
    platform,
};
use gtts_agent_core::{ipc::Message, settings::AgentSettings};
use tokio::sync::broadcast;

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
    /// Sertifika yenilenince yeni kimlikle değiştirilir.
    http: std::sync::RwLock<reqwest::Client>,
    server_url: String,
    device_id: Uuid,
    tokens: Arc<TokenManager>,
    gate: Arc<Gate>,
    /// Son gönderim başarılı oldu mu (tepsi durumunda gösterilir).
    connected: AtomicBool,
    /// Tepsilere bildirim (mola penceresi aralıkları).
    notify: broadcast::Sender<Message>,
}

impl Sender {
    pub fn new(
        http: reqwest::Client,
        server_url: &str,
        device_id: Uuid,
        tokens: Arc<TokenManager>,
        gate: Arc<Gate>,
        notify: broadcast::Sender<Message>,
    ) -> Self {
        Self {
            http: std::sync::RwLock::new(http),
            server_url: server_url.to_owned(),
            device_id,
            tokens,
            gate,
            connected: AtomicBool::new(false),
            notify,
        }
    }

    /// Yenilenen sertifikayla kurulan istemciyi kullanmaya başlar.
    pub fn replace_client(&self, http: reqwest::Client) {
        *self.http.write().expect("istemci kilidi") = http;
    }

    /// Sertifika yenileme: yeni anahtar çiftinin CSR'si mevcut sertifikayla gönderilir.
    pub async fn renew(&self, csr: &str) -> Result<gtts_agent_core::register::RegisterResponse, SendError> {
        let url = format!("{}/agent/renew", self.server_url);
        let body = serde_json::json!({ "csr": csr });
        let res = self.send(|http| http.post(&url).json(&body)).await?;
        let status = res.status();
        if status != StatusCode::OK {
            let text = res.text().await.unwrap_or_default();
            return Err(anyhow::anyhow!("sertifika yenilenemedi ({status}): {text}").into());
        }
        Ok(res.json().await.context("yenileme yanıtı okunamadı")?)
    }
    pub fn is_connected(&self) -> bool {
        self.connected.load(Ordering::Relaxed)
    }

    /// Tepsinin sunucu çağrısı (yol izni çağıran tarafta denetlenir). Yanıt gövdesi JSON değilse null döner.
    pub async fn api(&self, method: &str, path: &str, body: Option<serde_json::Value>) -> Result<(u16, serde_json::Value), SendError> {
        let url = format!("{}{path}", self.server_url);
        let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| anyhow::anyhow!("geçersiz metot: {e}"))?;
        let res = self
            .send(|http| {
                let req = http.request(method.clone(), &url);
                match &body {
                    Some(b) => req.json(b),
                    None => req,
                }
            })
            .await?;
        let status = res.status().as_u16();
        let text = res.text().await.unwrap_or_default();
        Ok((status, serde_json::from_str(&text).unwrap_or(serde_json::Value::Null)))
    }

    /// Eki çok parçalı gövdeyle yükler (`/agent/attachments?{query}`).
    pub async fn upload(&self, query: &str, file_name: &str, data: Vec<u8>) -> Result<(u16, serde_json::Value), SendError> {
        let url = format!("{}/agent/attachments?{query}", self.server_url);
        let res = self
            .send(|http| {
                let part = reqwest::multipart::Part::bytes(data.clone()).file_name(file_name.to_owned());
                http.post(&url).multipart(reqwest::multipart::Form::new().part("dosya", part))
            })
            .await?;
        let status = res.status().as_u16();
        let text = res.text().await.unwrap_or_default();
        Ok((status, serde_json::from_str(&text).unwrap_or(serde_json::Value::Null)))
    }

    /// İsteği token ile gönderir; token sunucuda reddedilirse (ör. CRM'de iptal) bir kez yenileyip tekrar dener.
    async fn send(&self, build: impl Fn(&reqwest::Client) -> reqwest::RequestBuilder) -> Result<reqwest::Response, SendError> {
        for attempt in 0..2 {
            let token = self.tokens.access_token().await?;
            let http = self.http.read().expect("istemci kilidi").clone();
            let res = build(&http).bearer_auth(token).send().await.context("sunucuya ulaşılamadı")?;
            if res.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                self.tokens.invalidate().await;
                continue;
            }
            return Ok(res);
        }
        unreachable!("döngü en fazla iki kez döner")
    }

    /// Ajan ayarlarını çeker ve kapıyı günceller.
    pub async fn refresh_settings(&self) -> Result<(), SendError> {
        let url = format!("{}/agent/config", self.server_url);
        // Bağlantı durumu ayar isteğinden de güncellenir: açılışta kuyrukta olay yokken panel ilk
        // gönderime kadar (~1 dk) yanlışlıkla "çevrimdışı" göstermesin.
        let res = match self.send(|http| http.get(&url)).await {
            Ok(r) => r,
            Err(e) => {
                self.connected.store(false, Ordering::Relaxed);
                return Err(e);
            }
        };
        self.connected.store(true, Ordering::Relaxed);
        let status = res.status();
        if status != StatusCode::OK {
            let text = res.text().await.unwrap_or_default();
            return Err(match status {
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => SendError::Rejected(status, text),
                _ => anyhow::anyhow!("ayarlar alınamadı ({status}): {text}").into(),
            });
        }
        let settings: AgentSettings = res.json().await.context("ayar yanıtı okunamadı")?;
        self.gate.update(settings);
        Ok(())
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
                // Kişisel cihazda yalnızca toplama penceresinde okunur.
                ag_gecidi_mac: if self.gate.is_open() { platform::gateway_mac() } else { None },
                events: &events,
            };

            let url = format!("{}/agent/events", self.server_url);
            let res = match self.send(|http| http.post(&url).json(&body)).await {
                Ok(r) => r,
                Err(e) => {
                    self.connected.store(false, Ordering::Relaxed);
                    return Err(e);
                }
            };
            self.connected.store(true, Ordering::Relaxed);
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
            for p in &resp.pencereler {
                tracing::info!(pencere = ?p.tur, tarih = %p.tarih, "pencere açılmalı; tepsiye iletiliyor");
                let _ = self.notify.send(Message::Pencere { pencere: p.tur, tarih: p.tarih.clone() });
            }
            if !resp.siniflandir.is_empty() {
                tracing::info!(aralik = resp.siniflandir.len(), "mola penceresi gerekli; tepsiye iletiliyor");
                // Bağlı tepsi yoksa bildirim kaybolur; aralık akşam raporunda "açıklanmamış" olarak görünür.
                let _ = self.notify.send(Message::Siniflandir { araliklar: resp.siniflandir.clone() });
            }
        }
    }
}
