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

use crate::update::UpdateOffer;

/// `GET /agent/config` yanıtı: kapının ayarları ve (yalnızca Windows'ta) güncelleme duyurusu.
#[derive(serde::Deserialize)]
struct ConfigResponse {
    #[serde(flatten)]
    settings: AgentSettings,
    #[serde(default)]
    guncelleme: Option<UpdateOffer>,
}
use tokio::sync::{broadcast, watch};

#[derive(Debug, thiserror::Error)]
pub enum SendError {
    /// Sunucu cihazı ya da çalışanı tanımıyor/devre dışı bıraktı; olaylar kuyrukta bekler.
    #[error("sunucu cihazı reddetti ({0}): {1}")]
    Rejected(StatusCode, String),
    /// Yönetici cihazı uzaktan devre dışı bıraktı (403, CIHAZ_DEVRE_DISI).
    #[error("cihaz devre dışı: {0}")]
    Disabled(String),
    /// Yönetici cihazı uzaktan sildi (410, CIHAZ_SILINDI).
    #[error("cihaz silindi: {0}")]
    Deleted(String),
    /// Cihazın kayıtlı olduğu çalışanın kaydı kapalı (403, CALISAN_KAYDI_KAPALI): işten ayrılmış.
    #[error("çalışanın kaydı kapalı: {0}")]
    Departed(String),
    #[error(transparent)]
    Token(#[from] TokenError),
    #[error("{0:#}")]
    Other(#[from] anyhow::Error),
}

/// Sunucunun uzaktan komutları (bkz. server auth/agent-auth.ts).
const DISABLED_CODE: &str = "CIHAZ_DEVRE_DISI";
const DELETED_CODE: &str = "CIHAZ_SILINDI";
const DEPARTED_CODE: &str = "CALISAN_KAYDI_KAPALI";

/// Cihazın sunucudaki durumu: yönetici panelden devre dışı bırakabilir ya da silebilir.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Remote {
    Normal,
    /// Devre dışı: olay toplanmaz, masaüstü uygulamaları kapanır; ajan yeniden etkinleştirilmeyi bekler.
    Disabled(String),
    /// Silindi: ajan bu bilgisayardaki GTTS kimliğini siler ve durur.
    Deleted(String),
    /// Çalışan ayrıldı: ajan bu bilgisayardaki GTTS kimliğini siler; bilgisayar yeniden kayda açılır
    /// (bilgisayarı devralan kendi hesabıyla girer). Devre dışı bırakmanın aksine beklemez.
    Departed(String),
}

/// Gövdesi okunmuş sunucu yanıtı (uzaktan komut denetimi için gövde önceden okunur).
pub struct Resp {
    status: StatusCode,
    body: Vec<u8>,
}

impl Resp {
    pub fn status(&self) -> StatusCode {
        self.status
    }

    pub async fn text(self) -> Result<String, std::string::FromUtf8Error> {
        String::from_utf8(self.body)
    }

    pub async fn json<T: serde::de::DeserializeOwned>(self) -> Result<T, serde_json::Error> {
        serde_json::from_slice(&self.body)
    }
}

/// Yanıt bir uzaktan komut mu: 410 + CIHAZ_SILINDI ya da 403 + CIHAZ_DEVRE_DISI. Değilse `None`; 401 ve
/// kodsuz 403 cihazın durumu hakkında bir şey söylemez (token sorunu olabilir).
pub fn classify(status: StatusCode, body: &[u8]) -> Option<Remote> {
    let v: serde_json::Value = serde_json::from_slice(body).unwrap_or_default();
    let mesaj = v["hata"].as_str().unwrap_or_default().to_owned();
    match (status, v["kod"].as_str()) {
        (StatusCode::GONE, Some(DELETED_CODE)) => Some(Remote::Deleted(mesaj)),
        (StatusCode::FORBIDDEN, Some(DISABLED_CODE)) => Some(Remote::Disabled(mesaj)),
        (StatusCode::FORBIDDEN, Some(DEPARTED_CODE)) => Some(Remote::Departed(mesaj)),
        (StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::GONE, _) => None,
        // Sunucuya ulaşılamadı (vekilin 502'si gibi): cihazın durumu bilinmiyor.
        _ if status.is_server_error() => None,
        _ => Some(Remote::Normal),
    }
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
    /// Sunucunun son bildirdiği cihaz durumu (uzaktan devre dışı bırakma / silme).
    remote: watch::Sender<Remote>,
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
            remote: watch::Sender::new(Remote::Normal),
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

    /// Cihazın sunucudaki durumu; değişince haber verir.
    pub fn remote(&self) -> watch::Receiver<Remote> {
        self.remote.subscribe()
    }

    pub fn remote_now(&self) -> Remote {
        self.remote.borrow().clone()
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
        // Yeniden denemede dosya kopyalanmaz (Bytes paylaşımlıdır): 25 MB'lık ek bellekte bir kez durur.
        let data = bytes::Bytes::from(data);
        let res = self
            .send(|http| {
                let len = data.len() as u64;
                let part = reqwest::multipart::Part::stream_with_length(reqwest::Body::from(data.clone()), len).file_name(file_name.to_owned());
                http.post(&url).multipart(reqwest::multipart::Form::new().part("dosya", part))
            })
            .await?;
        let status = res.status().as_u16();
        let text = res.text().await.unwrap_or_default();
        Ok((status, serde_json::from_str(&text).unwrap_or(serde_json::Value::Null)))
    }

    /// İsteği token ile gönderir; token sunucuda reddedilirse (ör. CRM'de iptal) bir kez yenileyip tekrar dener.
    ///
    /// Token alınamasa da (CRM oturumu bitmiş, çalışan ayrılmış) istek token'sız gönderilir: sunucu
    /// uzaktan komutları (devre dışı, silindi) yalnızca cihaz sertifikasına bakarak verir. Sunucu yine 401
    /// derse token hatası döner. Uzaktan komut `Disabled`/`Deleted` hatası olur ve durum güncellenir.
    async fn send(&self, build: impl Fn(&reqwest::Client) -> reqwest::RequestBuilder) -> Result<Resp, SendError> {
        for attempt in 0..2 {
            let (token, token_error) = match self.tokens.access_token().await {
                Ok(t) => (Some(t), None),
                Err(e) => (None, Some(e)),
            };
            let http = self.http.read().expect("istemci kilidi").clone();
            let req = build(&http);
            let req = match &token {
                Some(t) => req.bearer_auth(t),
                None => req,
            };
            let res = req.send().await.context("sunucuya ulaşılamadı")?;
            let status = res.status();
            let body = res.bytes().await.context("sunucu yanıtı okunamadı")?.to_vec();
            match classify(status, &body) {
                Some(Remote::Deleted(m)) => {
                    self.set_remote(Remote::Deleted(m.clone()));
                    return Err(SendError::Deleted(m));
                }
                Some(Remote::Disabled(m)) => {
                    self.set_remote(Remote::Disabled(m.clone()));
                    return Err(SendError::Disabled(m));
                }
                Some(Remote::Departed(m)) => {
                    self.set_remote(Remote::Departed(m.clone()));
                    return Err(SendError::Departed(m));
                }
                Some(Remote::Normal) => self.set_remote(Remote::Normal),
                None => {}
            }
            if let Some(e) = token_error {
                return Err(e.into());
            }
            if status == StatusCode::UNAUTHORIZED && attempt == 0 {
                self.tokens.invalidate().await;
                continue;
            }
            return Ok(Resp { status, body });
        }
        unreachable!("döngü en fazla iki kez döner")
    }

    fn set_remote(&self, r: Remote) {
        self.remote.send_if_modified(|cur| {
            // Silinen ya da çalışanı ayrılan cihaz geri dönmez (ajan kimliği siler).
            if *cur == r || matches!(cur, Remote::Deleted(_) | Remote::Departed(_)) {
                return false;
            }
            *cur = r;
            true
        });
    }

    /// Cihaz sertifikalı istemci (güncelleme indirmesi de aynı sunucudan bununla yapılır).
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn http_client(&self) -> reqwest::Client {
        self.http.read().expect("istemci kilidi").clone()
    }

    /// Ajan ayarlarını çeker ve kapıyı günceller. Sunucu yeni bir Windows ajanı sürümü duyurduysa döndürür.
    pub async fn refresh_settings(&self) -> Result<Option<UpdateOffer>, SendError> {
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
        let body: ConfigResponse = res.json().await.context("ayar yanıtı okunamadı")?;
        self.gate.update(body.settings);
        Ok(body.guncelleme)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uzaktan_komut_ayirt_edilir() {
        let body = |kod: &str| serde_json::json!({ "hata": "Cihaz yönetici tarafından silindi", "kod": kod }).to_string().into_bytes();
        assert_eq!(
            classify(StatusCode::GONE, &body(DELETED_CODE)),
            Some(Remote::Deleted("Cihaz yönetici tarafından silindi".into()))
        );
        assert!(matches!(classify(StatusCode::FORBIDDEN, &body(DISABLED_CODE)), Some(Remote::Disabled(_))));
        assert!(matches!(classify(StatusCode::FORBIDDEN, &body(DEPARTED_CODE)), Some(Remote::Departed(_))));
        // Kodsuz 403 (ör. token başkasına ait) ve 401 durumu değiştirmez; 410 da ancak kodla silme sayılır.
        assert_eq!(classify(StatusCode::FORBIDDEN, r#"{"hata":"Token cihazın sahibine ait değil"}"#.as_bytes()), None);
        assert_eq!(classify(StatusCode::UNAUTHORIZED, b""), None);
        assert_eq!(classify(StatusCode::GONE, b"<html>"), None);
        assert_eq!(classify(StatusCode::BAD_GATEWAY, b""), None);
        assert_eq!(classify(StatusCode::ACCEPTED, b"{}"), Some(Remote::Normal));
        assert_eq!(classify(StatusCode::NOT_FOUND, b"{}"), Some(Remote::Normal));
    }
}
