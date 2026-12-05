//! CRM girişi: OAuth2 cihaz akışı (RFC 8628) ve token yenileme.
//!
//! Çalışan, ajanın gösterdiği adresi tarayıcıda açar, kodu girer ve şirket e-postası ile CRM
//! şifresiyle giriş yapar. Ajan bu sırada token uç noktasını yoklar. Alınan erişim token'ı
//! (en fazla 1 saat) her istekte gönderilir, süresi dolmadan yenileme token'ıyla yenilenir.

use std::{sync::Arc, time::Duration};

use anyhow::{Context, anyhow, bail};
use chrono::{TimeDelta, Utc};
use serde::Deserialize;
use tokio::sync::Mutex;

use crate::identity::{StateDir, Tokens};

/// CRM'de ajan için tanımlı OAuth2 istemcisi; token'larda `azp` olarak döner.
pub const CLIENT_ID: &str = "gtts-ajan";
const SCOPE: &str = "openid offline_access";
const DEVICE_CODE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
/// Erişim token'ı bitmeden bu kadar önce yenilenir.
const REFRESH_MARGIN: TimeDelta = TimeDelta::seconds(60);

#[derive(Debug, Deserialize)]
struct Discovery {
    device_authorization_endpoint: String,
    token_endpoint: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeviceAuthorization {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub verification_uri_complete: Option<String>,
    pub expires_in: u64,
    pub interval: Option<u64>,
}

#[derive(Debug, Deserialize)]
pub struct TokenResponse {
    pub access_token: String,
    pub expires_in: Option<i64>,
    pub refresh_token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct OAuthError {
    error: String,
    error_description: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum TokenError {
    /// Yenileme token'ı geçersiz (çalışan ayrıldı, oturum iptal edildi): yeniden kayıt gerekir.
    #[error("CRM oturumu sona erdi; `gtts-agent register` ile yeniden giriş yapılmalı")]
    SessionEnded,
    #[error("{0:#}")]
    Other(#[from] anyhow::Error),
}

/// CRM'in OIDC uç noktaları. Adresler ilk gerektiğinde öğrenilir: ajan açılırken CRM'e ulaşılamasa da
/// (otel ağı, VPN kapalı, CRM bakımda) kayıt başlar; öğrenme başarısız olursa bir sonraki çağrıda yeniden denenir.
pub struct Oidc {
    http: reqwest::Client,
    issuer: String,
    endpoints: tokio::sync::OnceCell<Discovery>,
}

impl Oidc {
    pub fn new(http: reqwest::Client, issuer: &str) -> Self {
        Self { http, issuer: issuer.to_owned(), endpoints: tokio::sync::OnceCell::new() }
    }

    /// Uç noktaları hemen öğrenir (komut satırı kaydı: CRM'e ulaşılamıyorsa hemen söylensin).
    pub async fn discover(http: reqwest::Client, issuer: &str) -> anyhow::Result<Self> {
        let oidc = Self::new(http, issuer);
        oidc.endpoints().await?;
        Ok(oidc)
    }

    async fn endpoints(&self) -> anyhow::Result<&Discovery> {
        self.endpoints
            .get_or_try_init(|| async {
                let url = format!("{}/.well-known/openid-configuration", self.issuer);
                self.http
                    .get(&url)
                    .send()
                    .await
                    .with_context(|| format!("CRM'e ulaşılamadı: {url}"))?
                    .error_for_status()?
                    .json::<Discovery>()
                    .await
                    .context("CRM OIDC yapılandırması okunamadı")
            })
            .await
    }

    /// Cihaz akışını başlatır. Bilgisayarın adı ve platformu da gönderilir: CRM'in onay sayfası kodun hangi
    /// bilgisayardan istendiğini gösterir (başkasının kodunu onaylamaya karşı). Tanımayan CRM bu alanları yok sayar.
    pub async fn start_device_flow(&self) -> anyhow::Result<DeviceAuthorization> {
        let hostname = gethostname::gethostname().to_string_lossy().into_owned();
        let platform = gtts_agent_core::register::current_platform();
        let mut form = vec![("client_id", CLIENT_ID), ("scope", SCOPE), ("platform", platform)];
        if !hostname.is_empty() {
            form.push(("cihaz_adi", hostname.as_str()));
        }
        let res = self
            .http
            .post(&self.endpoints().await?.device_authorization_endpoint)
            .form(&form)
            .send()
            .await
            .context("cihaz akışı başlatılamadı")?;
        if !res.status().is_success() {
            bail!("cihaz akışı reddedildi: {}", res.text().await.unwrap_or_default());
        }
        Ok(res.json().await?)
    }

    async fn token_request(&self, form: &[(&str, &str)]) -> anyhow::Result<Result<TokenResponse, OAuthError>> {
        let url = &self.endpoints().await?.token_endpoint;
        let res = self.http.post(url).form(form).send().await.context("CRM'e ulaşılamadı")?;
        if res.status().is_success() {
            Ok(Ok(res.json().await.context("token yanıtı okunamadı")?))
        } else {
            let status = res.status();
            let body = res.text().await.unwrap_or_default();
            Ok(Err(serde_json::from_str(&body).map_err(|_| anyhow!("token uç noktası {status} döndü: {body}"))?))
        }
    }

    /// Kullanıcı onaylayana kadar token uç noktasını yoklar (RFC 8628 §3.4–3.5).
    pub async fn poll(&self, auth: &DeviceAuthorization) -> anyhow::Result<TokenResponse> {
        self.poll_every(auth, Duration::ZERO).await
    }

    /// `poll`, ama en az `min_interval` arayla (CRM'in istediğinden seyrek yoklamak serbesttir): uzun süre
    /// kimsenin kaydetmediği bilgisayar CRM'e her beş saniyede istek göndermesin.
    pub async fn poll_every(&self, auth: &DeviceAuthorization, min_interval: Duration) -> anyhow::Result<TokenResponse> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(auth.expires_in);
        let mut interval = Duration::from_secs(auth.interval.unwrap_or(5)).max(min_interval);
        loop {
            if tokio::time::Instant::now() >= deadline {
                bail!("kodun süresi doldu; yeniden deneyin");
            }
            tokio::time::sleep(interval).await;
            let form = [("grant_type", DEVICE_CODE_GRANT), ("device_code", &auth.device_code), ("client_id", CLIENT_ID)];
            match self.token_request(&form).await? {
                Ok(tokens) => return Ok(tokens),
                Err(e) => match e.error.as_str() {
                    "authorization_pending" => {}
                    "slow_down" => interval += Duration::from_secs(5),
                    "access_denied" => bail!("giriş reddedildi"),
                    "expired_token" => bail!("kodun süresi doldu; yeniden deneyin"),
                    other => bail!("giriş başarısız: {other} {}", e.error_description.unwrap_or_default()),
                },
            }
        }
    }

    pub async fn refresh(&self, refresh_token: &str) -> Result<TokenResponse, TokenError> {
        let form = [("grant_type", "refresh_token"), ("refresh_token", refresh_token), ("client_id", CLIENT_ID)];
        match self.token_request(&form).await? {
            Ok(t) => Ok(t),
            Err(e) if e.error == "invalid_grant" => Err(TokenError::SessionEnded),
            Err(e) => Err(anyhow!("token yenilenemedi: {}", e.error).into()),
        }
    }
}

/// Token yanıtını saklanacak biçime çevirir; yanıtta yenileme token'ı yoksa eskisi korunur.
pub fn to_tokens(resp: TokenResponse, previous_refresh: Option<&str>) -> anyhow::Result<Tokens> {
    let refresh_token = resp
        .refresh_token
        .or_else(|| previous_refresh.map(str::to_owned))
        .context("CRM yenileme token'ı vermedi (offline_access kapsamı gerekli)")?;
    Ok(Tokens {
        refresh_token,
        access_expires: Some(Utc::now() + TimeDelta::seconds(resp.expires_in.unwrap_or(3600))),
        access_token: Some(resp.access_token),
    })
}

/// Geçerli bir erişim token'ı sağlar; gerektiğinde yeniler ve yeni token'ları diske yazar.
///
/// CRM yenileme token'ını reddederse (oturum iptal edildi, uzun süre çevrimdışı kalındı) oturum "bitti"
/// sayılır: CRM'e yeniden sorulmaz, ajan yeniden giriş başlatır (`session_ended`) ve yeni token'lar
/// `replace` ile gelene kadar istekler token'sız gider (sunucu uzaktan komutları yine bildirir).
pub struct TokenManager {
    oidc: Oidc,
    state: Arc<StateDir>,
    tokens: Mutex<Tokens>,
    ended: tokio::sync::watch::Sender<bool>,
}

impl TokenManager {
    pub fn new(oidc: Oidc, state: Arc<StateDir>, tokens: Tokens) -> Self {
        Self { oidc, state, tokens: Mutex::new(tokens), ended: tokio::sync::watch::Sender::new(false) }
    }

    pub async fn access_token(&self) -> Result<String, TokenError> {
        if *self.ended.borrow() {
            return Err(TokenError::SessionEnded);
        }
        let mut t = self.tokens.lock().await;
        if let (Some(token), Some(exp)) = (&t.access_token, t.access_expires)
            && exp - REFRESH_MARGIN > Utc::now()
        {
            return Ok(token.clone());
        }
        let resp = match self.oidc.refresh(&t.refresh_token).await {
            Err(TokenError::SessionEnded) => {
                if !self.ended.send_replace(true) {
                    tracing::warn!("CRM oturumu sona erdi; yeniden giriş bekleniyor, kayıtlar bilgisayarda birikiyor");
                }
                return Err(TokenError::SessionEnded);
            }
            r => r?,
        };
        *t = to_tokens(resp, Some(&t.refresh_token))?;
        self.state.save_tokens(&t)?;
        tracing::debug!("erişim token'ı yenilendi");
        Ok(t.access_token.clone().expect("az önce yazıldı"))
    }

    /// Sunucu token'ı reddettiyse bir sonraki çağrıda yenilensin.
    pub async fn invalidate(&self) {
        self.tokens.lock().await.access_token = None;
    }

    /// CRM oturumu bitti mi; değişince haber verir.
    pub fn session_ended(&self) -> tokio::sync::watch::Receiver<bool> {
        self.ended.subscribe()
    }

    /// Yeniden girişle alınan token'ları diske yazar ve kullanmaya başlar.
    pub async fn replace(&self, tokens: Tokens) -> anyhow::Result<()> {
        let mut t = self.tokens.lock().await;
        self.state.save_tokens(&tokens)?;
        *t = tokens;
        self.ended.send_replace(false);
        Ok(())
    }

    pub fn oidc(&self) -> &Oidc {
        &self.oidc
    }
}

#[cfg(test)]
mod tests {
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{body_string_contains, method, path},
    };

    use super::*;

    async fn crm() -> (MockServer, Oidc) {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/.well-known/openid-configuration"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "device_authorization_endpoint": format!("{}/device", server.uri()),
                "token_endpoint": format!("{}/token", server.uri()),
            })))
            .mount(&server)
            .await;
        let oidc = Oidc::discover(reqwest::Client::new(), &server.uri()).await.unwrap();
        (server, oidc)
    }

    fn auth() -> DeviceAuthorization {
        DeviceAuthorization {
            device_code: "dc".into(),
            user_code: "ABCD-EFGH".into(),
            verification_uri: "http://crm/device".into(),
            verification_uri_complete: None,
            expires_in: 60,
            interval: Some(0),
        }
    }

    #[tokio::test]
    async fn onay_gelene_kadar_yoklar() {
        let (server, oidc) = crm().await;
        Mock::given(method("POST"))
            .and(path("/token"))
            .and(body_string_contains("device_code=dc"))
            .respond_with(ResponseTemplate::new(400).set_body_json(serde_json::json!({ "error": "authorization_pending" })))
            .up_to_n_times(2)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token": "at", "token_type": "Bearer", "expires_in": 3600, "refresh_token": "rt"
            })))
            .mount(&server)
            .await;

        let t = oidc.poll(&auth()).await.unwrap();
        assert_eq!(t.access_token, "at");
        assert_eq!(t.refresh_token.as_deref(), Some("rt"));
        assert_eq!(server.received_requests().await.unwrap().iter().filter(|r| r.url.path() == "/token").count(), 3);
    }

    #[tokio::test]
    async fn reddedilen_giris_hata_verir() {
        let (server, oidc) = crm().await;
        Mock::given(method("POST"))
            .and(path("/token"))
            .respond_with(ResponseTemplate::new(400).set_body_json(serde_json::json!({ "error": "access_denied" })))
            .mount(&server)
            .await;
        let err = oidc.poll(&auth()).await.unwrap_err();
        assert!(err.to_string().contains("reddedildi"));
    }

    #[tokio::test]
    async fn suresi_yaklasan_token_yenilenir_ve_kaydedilir() {
        let (server, oidc) = crm().await;
        Mock::given(method("POST"))
            .and(path("/token"))
            .and(body_string_contains("grant_type=refresh_token"))
            .and(body_string_contains("refresh_token=eski"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token": "yeni-at", "expires_in": 3600, "refresh_token": "yeni-rt"
            })))
            .expect(1)
            .mount(&server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(StateDir::new(dir.path()));
        let expiring = Tokens {
            refresh_token: "eski".into(),
            access_token: Some("eski-at".into()),
            access_expires: Some(Utc::now() + TimeDelta::seconds(30)),
        };
        let mgr = TokenManager::new(oidc, state.clone(), expiring);
        assert_eq!(mgr.access_token().await.unwrap(), "yeni-at");
        // İkinci çağrı önbellekten gelir (expect(1)).
        assert_eq!(mgr.access_token().await.unwrap(), "yeni-at");
        assert_eq!(state.load_tokens().unwrap().unwrap().refresh_token, "yeni-rt");
    }

    #[tokio::test]
    async fn gecersiz_yenileme_tokeni_oturumu_bitirir() {
        let (server, oidc) = crm().await;
        Mock::given(method("POST"))
            .and(path("/token"))
            .respond_with(ResponseTemplate::new(400).set_body_json(serde_json::json!({ "error": "invalid_grant" })))
            .mount(&server)
            .await;
        let dir = tempfile::tempdir().unwrap();
        let mgr = TokenManager::new(
            oidc,
            Arc::new(StateDir::new(dir.path())),
            Tokens { refresh_token: "iptal".into(), access_token: None, access_expires: None },
        );
        assert!(matches!(mgr.access_token().await, Err(TokenError::SessionEnded)));
        assert!(*mgr.session_ended().borrow());
        // Oturum bitince CRM'e yeniden sorulmaz.
        assert!(matches!(mgr.access_token().await, Err(TokenError::SessionEnded)));
        assert_eq!(server.received_requests().await.unwrap().iter().filter(|r| r.url.path() == "/token").count(), 1);

        let yeni = Tokens {
            refresh_token: "yeni".into(),
            access_token: Some("yeni-at".into()),
            access_expires: Some(Utc::now() + TimeDelta::hours(1)),
        };
        mgr.replace(yeni).await.unwrap();
        assert!(!*mgr.session_ended().borrow());
        assert_eq!(mgr.access_token().await.unwrap(), "yeni-at");
    }

    #[tokio::test]
    async fn crm_ilk_gerektiginde_bulunur() {
        // Açılışta CRM'e ulaşılamasa da ajan başlar; adresler ilk istekte öğrenilir.
        let oidc = Oidc::new(reqwest::Client::new(), "http://127.0.0.1:9");
        assert!(oidc.refresh("x").await.is_err());
        let (server, _) = crm().await;
        Mock::given(method("POST"))
            .and(path("/device"))
            .and(body_string_contains("cihaz_adi="))
            .and(body_string_contains("platform="))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "device_code": "dc", "user_code": "ABCD-EFGH", "verification_uri": "http://crm/device", "expires_in": 600
            })))
            .mount(&server)
            .await;
        let oidc = Oidc::new(reqwest::Client::new(), &server.uri());
        assert_eq!(oidc.start_device_flow().await.unwrap().user_code, "ABCD-EFGH");
    }
}
