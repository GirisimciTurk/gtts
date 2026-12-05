//! CRM oturumu sona erince yeniden giriş (bkz. `oauth::TokenManager`). Cihaz kaydı (kimlik, sertifika,
//! kuyruk) korunur, yalnızca token'lar değişir; yönetici müdahalesi gerekmez.
//!
//! Ajan cihaz akışını kendisi başlatır ve adresi, kodu tepsiye bildirir (`Status.giris`); tepsi tarayıcıyı
//! açar. Çalışan bilgisayarın başında değilken (ekran kilitli, uykuda ya da boşta) kod alınmaz: kimsenin
//! görmeyeceği kodlar için CRM'e sürekli istek gitmesin. Kodun süresi dolarsa çalışan başındaysa yenisi alınır.
//!
//! Giriş yapan, bilgisayarın kayıtlı olduğu çalışan olmalıdır. Yeni token'la sunucuya sorulur; sunucu
//! reddederse (başka çalışanın hesabı, kaydı kapalı çalışan) token'lar atılır, açıklama tepside gösterilir
//! ve birkaç dakika sonra yeni kod alınır.

use std::{sync::Arc, time::Duration};

use chrono::{TimeDelta, Utc};
use gtts_agent_core::ipc::Login;
use tokio::sync::watch;

use crate::{
    oauth::{TokenManager, to_tokens},
    sender::Sender,
};

/// Çalışan bilgisayarın başında mı diye bakma aralığı.
const PRESENCE_POLL: Duration = Duration::from_secs(10);
/// Cihaz akışı başlatılamazsa (CRM'e ulaşılamıyor) yeniden deneme aralığı.
const RETRY: Duration = Duration::from_secs(60);
/// Sunucu yeni girişi reddettiyse yeni kod için bekleme.
const REJECTED_WAIT: Duration = Duration::from_secs(5 * 60);
/// Bu kadar kod üst üste kullanılmadan süresi dolarsa yenisi için `IGNORED_WAIT` beklenir.
const IGNORED_LIMIT: u32 = 3;
const IGNORED_WAIT: Duration = Duration::from_secs(30 * 60);

/// Yeniden girişin tepsiye görünen durumu.
#[derive(Default)]
pub struct Relogin {
    /// Geçerli kod (tarayıcıda açılacak adres).
    pub login: watch::Sender<Option<Login>>,
    /// Son girişi sunucu reddettiyse nedeni (çalışana gösterilir).
    pub rejected: std::sync::Mutex<Option<String>>,
}

impl Relogin {
    pub fn current(&self) -> Option<Login> {
        self.login.borrow().clone()
    }

    pub fn rejected(&self) -> Option<String> {
        self.rejected.lock().expect("yeniden giriş kilidi").clone()
    }

    fn set(&self, login: Option<Login>, rejected: Option<String>) {
        self.login.send_replace(login);
        *self.rejected.lock().expect("yeniden giriş kilidi") = rejected;
    }
}

/// Oturum bittikçe yeniden giriş yaptırır. `at_desk`: çalışan bilgisayarın başında mı (kilitli, uykuda,
/// boşta değil). `changed`: tepsilere yeni durum bildirilir.
pub async fn run(
    tokens: Arc<TokenManager>,
    sender: Arc<Sender>,
    relogin: Arc<Relogin>,
    at_desk: impl Fn() -> bool,
    changed: impl Fn(),
) {
    let mut ended = tokens.session_ended();
    let mut ignored = 0;
    loop {
        if ended.wait_for(|e| *e).await.is_err() {
            return;
        }
        while !at_desk() {
            tokio::time::sleep(PRESENCE_POLL).await;
        }
        let oidc = tokens.oidc();
        let auth = match oidc.start_device_flow().await {
            Ok(a) => a,
            Err(e) => {
                tracing::warn!(error = format!("{e:#}"), "yeniden giriş başlatılamadı; bir dakika sonra yeniden denenecek");
                tokio::time::sleep(RETRY).await;
                continue;
            }
        };
        let adres = auth.verification_uri_complete.clone().unwrap_or_else(|| auth.verification_uri.clone());
        let bitis = Utc::now() + TimeDelta::seconds(i64::try_from(auth.expires_in).unwrap_or(600));
        relogin.set(Some(Login { adres, kod: auth.user_code.clone(), bitis }), None);
        changed();
        tracing::info!(kod = %auth.user_code, "yeniden giriş kodu tepsiye bildirildi");

        let new_tokens = match oidc.poll(&auth).await.and_then(|r| to_tokens(r, None)) {
            Ok(t) => t,
            Err(e) => {
                // Kodun süresi doldu ya da çalışan girişi reddetti.
                ignored += 1;
                tracing::info!(error = format!("{e:#}"), "yeniden giriş kodu kullanılmadı");
                relogin.set(None, None);
                changed();
                let wait = if ignored >= IGNORED_LIMIT { IGNORED_WAIT } else { Duration::from_secs(5) };
                tokio::time::sleep(wait).await;
                continue;
            }
        };
        ignored = 0;
        let access = new_tokens.access_token.clone().unwrap_or_default();
        match sender.check_owner(&access).await {
            Ok(Some(why)) => {
                tracing::warn!(neden = %why, "yeniden girişi sunucu kabul etmedi; token'lar atıldı");
                relogin.set(None, Some(why));
                changed();
                tokio::time::sleep(REJECTED_WAIT).await;
                continue;
            }
            Ok(None) => {}
            // Sunucuya şu an ulaşılamıyor: token'lar alınır, sahiplik ilk gönderimde denetlenir.
            Err(e) => tracing::warn!(error = format!("{e:#}"), "yeni giriş sunucuda denetlenemedi"),
        }
        if let Err(e) = tokens.replace(new_tokens).await {
            tracing::error!(error = format!("{e:#}"), "yeni token'lar kaydedilemedi");
        } else {
            tracing::info!("yeniden giriş yapıldı; bekleyen kayıtlar gönderilecek");
        }
        relogin.set(None, None);
        changed();
    }
}
