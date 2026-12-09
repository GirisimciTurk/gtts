//! "Toplantıya giriyorum" toplantısı. Açık toplantı sunucudan okunur (açılışta, her yoklamada ve
//! başlat/bitir öncesinde; `GET /agent/meeting`): tepsi yeniden başlasa ya da toplantı başka yerden
//! bitirilse de menü doğru kalır. Başlatma ya da bitirme başarısızsa kişiye bildirilir; uzun süren toplantı
//! saatte bir hatırlatılır ("Hâlâ toplantıda mısın?").

use std::{sync::Arc, time::Duration};

use chrono::{DateTime, Local, Utc};
use gtts_agent_core::client::AgentClient;
use tokio::sync::watch;
use uuid::Uuid;

use crate::{
    TrayCommand, tray,
    ui_common::{since, tr},
    window::{self, Opener},
};

/// Açık toplantı.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Meeting {
    pub id: Uuid,
    pub baslangic: DateTime<Utc>,
}

/// Toplantı bu kadar sürünce ve sonra bu aralıkla "Hâlâ toplantıda mısın?" hatırlatması.
const STILL_IN_MEETING: chrono::Duration = chrono::Duration::minutes(60);
/// Başlat/bitir öncesi sunucudan okuma en fazla bu kadar beklenir (pencere gecikmesin).
const REFRESH_TIMEOUT: Duration = Duration::from_secs(5);

pub struct Meetings {
    client: Arc<AgentClient>,
    tray: Option<tray::Tray>,
    /// Açık toplantı (bilinen son hâl).
    pub state: watch::Sender<Option<Meeting>>,
    /// Aynı anda tek başlat/bitir işlemi.
    busy: Arc<tokio::sync::Mutex<()>>,
    /// Hangi toplantı için bir sonraki "hâlâ toplantıda mısın" hatırlatması ne zaman.
    next_reminder: std::sync::Mutex<Option<(Uuid, DateTime<Utc>)>>,
}

/// `GET /agent/meeting` yanıtı: `Some(None)` açık toplantı yok, `None` yanıt anlaşılamadı.
fn parse_open(body: &serde_json::Value) -> Option<Option<Meeting>> {
    let t = body.get("toplanti")?;
    if t.is_null() {
        return Some(None);
    }
    let id = Uuid::parse_str(t["id"].as_str()?).ok()?;
    let baslangic = DateTime::parse_from_rfc3339(t["baslangic"].as_str()?).ok()?.to_utc();
    Some(Some(Meeting { id, baslangic }))
}

/// Başarısız başlat/bitir isteğinin kişiye açıklaması.
fn failure_text(result: &anyhow::Result<(u16, serde_json::Value)>) -> String {
    match result {
        Err(_) => tr("SyncHUB servisine ulaşılamadı; biraz sonra yeniden dene.").to_owned(),
        // Ajan servisi 502 verir: sunucuya ulaşamadı (CEVRIMDISI) ya da oturum, cihaz gibi bir neden (kod +
        // kişiye yazılmış metin).
        Ok((502, govde)) if govde["kod"].as_str().is_some_and(|k| k != "CEVRIMDISI") && govde["hata"].is_string() => {
            govde["hata"].as_str().unwrap_or_default().to_owned()
        }
        Ok((502..=504, _)) => tr("Sunucuya ulaşılamadı; bağlantını kontrol edip yeniden dene.").to_owned(),
        Ok((500.., _)) => tr("Sunucuda geçici bir sorun var; biraz sonra yeniden dene.").to_owned(),
        // Sunucunun gerekçesi (Türkçe, kişiye yazılmış); HTTP kodu gösterilmez.
        Ok((_, govde)) => govde["hata"].as_str().map_or_else(|| tr("Toplantı kaydedilemedi; biraz sonra yeniden dene.").to_owned(), str::to_owned),
    }
}

/// Hatırlatma zamanı geldi mi; geldiyse bir sonrakini kurar. Kişi bilgisayarın başında değilse beklenir.
fn reminder_due(next: &mut Option<(Uuid, DateTime<Utc>)>, open: Option<Meeting>, now: DateTime<Utc>, active: bool) -> bool {
    let Some(m) = open else {
        *next = None;
        return false;
    };
    let due = match *next {
        Some((id, t)) if id == m.id => t,
        _ => m.baslangic + STILL_IN_MEETING,
    };
    *next = Some((m.id, due));
    if now < due || !active {
        return false;
    }
    *next = Some((m.id, now + STILL_IN_MEETING));
    true
}

impl Meetings {
    pub fn new(client: Arc<AgentClient>, tray: Option<tray::Tray>) -> Arc<Self> {
        Arc::new(Self {
            client,
            tray,
            state: watch::Sender::new(None),
            busy: Arc::new(tokio::sync::Mutex::new(())),
            next_reminder: std::sync::Mutex::new(None),
        })
    }

    pub fn is_open(&self) -> bool {
        self.state.borrow().is_some()
    }

    /// Açık toplantıyı sunucudan okur. Okunamazsa (ajan bağlı değil, sunucuya ulaşılamadı, sunucu bu yolu
    /// bilmiyor) bilinen hâl değişmez.
    pub async fn refresh(&self) {
        if !self.client.usable() {
            return;
        }
        match tokio::time::timeout(REFRESH_TIMEOUT, self.client.api("GET", "/agent/meeting", None)).await {
            Ok(Ok((200, body))) => match parse_open(&body) {
                Some(m) => {
                    self.state.send_if_modified(|s| std::mem::replace(s, m) != m);
                }
                None => tracing::debug!(%body, "açık toplantı yanıtı anlaşılamadı"),
            },
            Ok(Ok((durum, _))) => tracing::debug!(durum, "açık toplantı okunamadı"),
            Ok(Err(e)) => tracing::debug!(error = %e, "açık toplantı okunamadı"),
            Err(_) => tracing::debug!("açık toplantı okunamadı (zaman aşımı)"),
        }
    }

    async fn notify(&self, baslik: &str, govde: &str, click: Option<TrayCommand>) {
        tray::notify(self.tray.as_ref(), baslik, govde, click).await;
    }

    /// Menüdeki "Toplantıya giriyorum…" ya da "Toplantıdan çıktım". Kişinin seçtiği, menüde gördüğü hâldir;
    /// sunucu başka bir şey söylüyorsa (toplantı başka yerden açılmış ya da bitmiş) ona uyulur.
    pub fn toggle(self: &Arc<Self>) {
        let Ok(guard) = self.busy.clone().try_lock_owned() else {
            // İşlem sürüyor; katılımcı penceresi açıksa öne gelir.
            window::focus("toplanti");
            return;
        };
        let this = self.clone();
        tokio::spawn(async move {
            let _guard = guard;
            let bitir = this.is_open();
            this.refresh().await;
            let simdi = *this.state.borrow();
            match (bitir, simdi) {
                (true, Some(m)) => this.end(m).await,
                // Başka yerden bitmiş: menü kendiliğinden düzelir.
                (true, None) => {}
                (false, Some(m)) => {
                    let (saat, ek) = since(m.baslangic);
                    let govde = tr("Toplantı {saat}{ek} beri açık. Bitince \"Toplantıdan çıktım\"ı seç.").replace("{saat}", &saat).replace("{ek}", ek);
                    this.notify(tr("Zaten toplantıdasın"), &govde, None).await;
                }
                (false, None) => this.start().await,
            }
        });
    }

    /// Katılımcı penceresinden sonra toplantıyı başlatır; pencere kapatılırsa (Vazgeç) başlamaz.
    async fn start(&self) {
        let Some((_, Some(sonuc))) = window::run("toplanti", None, Opener::User).await else { return };
        let katilimcilar = sonuc.get("katilimcilar").cloned().unwrap_or_else(|| serde_json::json!([]));
        let id = Uuid::new_v4();
        let zaman = Local::now().fixed_offset();
        let govde = serde_json::json!({ "islem": "BASLAT", "toplanti_id": id, "zaman": zaman.to_rfc3339(), "katilimcilar": katilimcilar });
        let sonuc = self.client.api("POST", "/agent/meeting", Some(govde)).await;
        match &sonuc {
            Ok((200, yanit)) => {
                let baslangic = yanit["baslangic"].as_str().and_then(|b| DateTime::parse_from_rfc3339(b).ok()).map_or_else(|| zaman.to_utc(), |b| b.to_utc());
                tracing::info!(%id, "toplantı başladı");
                self.state.send_replace(Some(Meeting { id, baslangic }));
            }
            _ => {
                tracing::warn!(sonuc = ?sonuc.as_ref().map(|(d, _)| d), "toplantı başlatılamadı");
                self.notify(tr("Toplantı başlatılamadı"), &failure_text(&sonuc), None).await;
            }
        }
    }

    async fn end(&self, m: Meeting) {
        let govde = serde_json::json!({ "islem": "BITIR", "toplanti_id": m.id, "zaman": Local::now().fixed_offset().to_rfc3339() });
        let sonuc = self.client.api("POST", "/agent/meeting", Some(govde)).await;
        match &sonuc {
            // 404: sunucuda böyle bir toplantı yok (silinmiş); açık sayılmaz.
            Ok((200 | 404, _)) => {
                tracing::info!(id = %m.id, "toplantı bitti");
                self.state.send_if_modified(|s| s.take().is_some());
            }
            _ => {
                tracing::warn!(sonuc = ?sonuc.as_ref().map(|(d, _)| d), "toplantı bitirilemedi");
                self.notify(tr("Toplantı bitirilemedi"), &failure_text(&sonuc), None).await;
            }
        }
    }

    /// Uzun süren toplantı: saatte bir "Hâlâ toplantıda mısın?" (kişi bilgisayarın başındayken).
    pub async fn remind(&self, active: bool) {
        let open = *self.state.borrow();
        let due = reminder_due(&mut self.next_reminder.lock().expect("kilit"), open, Utc::now(), active);
        if due {
            self.notify(tr("Hâlâ toplantıda mısın?"), tr("Bitince \"Toplantıdan çıktım\"ı seç."), Some(TrayCommand::Panel(None))).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acik_toplanti_yaniti() {
        assert_eq!(parse_open(&serde_json::json!({ "toplanti": null })), Some(None));
        let m = parse_open(&serde_json::json!({ "toplanti": {
            "id": "6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f", "baslangic": "2026-12-05T07:05:00Z", "katilimci_sayisi": 3 } }));
        let m = m.flatten().expect("toplantı");
        assert_eq!(m.baslangic.to_rfc3339(), "2026-12-05T07:05:00+00:00");
        // Eski sunucu ya da beklenmeyen yanıt: bilinen hâl değişmez.
        assert_eq!(parse_open(&serde_json::json!({ "message": "Route GET:/agent/meeting not found" })), None);
        assert_eq!(parse_open(&serde_json::json!({ "toplanti": { "id": "x" } })), None);
    }

    #[test]
    fn basarisizlik_metni() {
        assert_eq!(failure_text(&Err(anyhow::anyhow!("x"))), "SyncHUB servisine ulaşılamadı; biraz sonra yeniden dene.");
        assert_eq!(failure_text(&Ok((502, serde_json::json!({ "hata": "bağlantı reddedildi" })))), "Sunucuya ulaşılamadı; bağlantını kontrol edip yeniden dene.");
        assert_eq!(failure_text(&Ok((400, serde_json::json!({ "hata": "Zaman gelecekte olamaz" })))), "Zaman gelecekte olamaz");
        assert_eq!(failure_text(&Ok((409, serde_json::json!({})))), "Toplantı kaydedilemedi; biraz sonra yeniden dene.");
        assert_eq!(failure_text(&Ok((500, serde_json::json!({ "hata": "Sunucu hatası" })))), "Sunucuda geçici bir sorun var; biraz sonra yeniden dene.");
        let oturum = serde_json::json!({ "kod": "OTURUM_BITTI", "hata": "SyncHUB oturumun sona erdi; yeniden giriş yap." });
        assert_eq!(failure_text(&Ok((502, oturum))), "SyncHUB oturumun sona erdi; yeniden giriş yap.");
    }

    #[test]
    fn saatte_bir_hatirlatma() {
        let t = |s: &str| DateTime::parse_from_rfc3339(s).unwrap().to_utc();
        let m = Meeting { id: Uuid::nil(), baslangic: t("2026-12-05T09:00:00Z") };
        let mut next = None;
        assert!(!reminder_due(&mut next, Some(m), t("2026-12-05T09:59:00Z"), true));
        assert!(!reminder_due(&mut next, Some(m), t("2026-12-05T10:00:30Z"), false), "kişi başında değil");
        assert!(reminder_due(&mut next, Some(m), t("2026-12-05T10:05:00Z"), true));
        assert!(!reminder_due(&mut next, Some(m), t("2026-12-05T10:06:00Z"), true), "bir kez");
        assert!(reminder_due(&mut next, Some(m), t("2026-12-05T11:05:00Z"), true), "bir saat sonra yine");
        assert!(!reminder_due(&mut next, None, t("2026-12-05T12:05:00Z"), true));
        assert_eq!(next, None);
    }
}
