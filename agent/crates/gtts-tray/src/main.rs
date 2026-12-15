//! SyncHUB ajanı — kullanıcı süreci (tepsi). Şartname v2 → Masaüstü ajanı → Süreç yapısı.
//!
//! Kullanıcı oturumunda sürekli çalışır: tepsi simgesi ve menüsü, boşta algılama ve ajan servisiyle
//! (sistem süreci) yerel soket bağlantısı. Sunucuya doğrudan bağlanmaz. Web motoru içermez: bekleme
//! belleği düşük kalır (iki süreç toplamı 60 MB sınırı). Pencereler (`gtts-ui`) gerektiğinde ayrı
//! süreç olarak başlatılır ve kapanınca biter.
//!
//! Linux'ta `gtts-tray --durum` çalışan tepsiye ana pencereyi açtırır (tepsi alanı olmayan masaüstleri).

// Windows'ta konsol penceresi açılmasın (oturum açılışında başlatılır).
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

#[cfg(target_os = "linux")]
mod autostart;
mod idle;
#[cfg(target_os = "linux")]
mod instance;
#[cfg_attr(not(windows), allow(dead_code))] // Linux'ta günlük standart çıktıya gider.
mod log_file;
mod meeting;
mod poll;
#[cfg(target_os = "linux")]
mod tray_linux;
#[cfg(target_os = "linux")]
use tray_linux as tray;
#[cfg(windows)]
mod tray_windows;
#[cfg(windows)]
use tray_windows as tray;
mod ui_common;
mod window;

/// Tepsi simgesi henüz olmayan platformlar (macOS).
#[cfg(not(any(target_os = "linux", windows)))]
mod tray {
    use crate::{TrayCommand, ui_common::View};

    #[derive(Clone)]
    pub struct Tray;

    impl Tray {
        pub async fn set_view(&self, _: View) {}
    }

    pub async fn spawn(_: tokio::sync::mpsc::UnboundedSender<TrayCommand>) -> Option<Tray> {
        tracing::warn!("bu platformda tepsi simgesi henüz yok");
        None
    }

    pub async fn notify(_: Option<&Tray>, baslik: &str, _: &str, _: Option<TrayCommand>) {
        tracing::info!(baslik, "bildirim (bu platformda masaüstü bildirimi henüz yok)");
    }

    pub async fn relogin_done(_: Option<&Tray>) {}

    pub fn open_url(_: &str) {}

    pub fn allow_foreground(_: u32) {}

    pub fn registration_pending() -> bool {
        false
    }
}

use std::{path::PathBuf, sync::Arc, time::Duration};

use chrono::Local;
use gtts_agent_core::{
    client::{self, AgentClient},
    errors,
    event::WindowKind,
    ipc::{Login, Request},
};
use tokio::{
    sync::{mpsc, watch},
    time::Instant,
};

use crate::{
    idle::IdleChange,
    meeting::Meetings,
    ui_common::{View, tr},
    window::Opener,
};

const DEFAULT_IDLE_THRESHOLD_SN: u32 = 15 * 60;
const SUGGESTION_POLL: Duration = Duration::from_secs(5 * 60);
/// Yeni bildirimler (yöneticiye istisnalar, İK'ya hatırlatmalar), dil tercihi, açık toplantı ve günün
/// toplantıları dakikada bir çekilir (kişi uzaktayken ya da mesai dışında 10 dakikada bir; bkz. `poll`).
const NOTIFICATION_POLL: Duration = Duration::from_secs(60);
/// Hatırlatmalara (planlı toplantı, uzun süren toplantı) bu aralıkla bakılır; ağa gitmez.
const REMINDER_TICK: Duration = Duration::from_secs(30);
/// Kabul edilen planlı toplantı bu kadar önce hatırlatılır.
const MEETING_REMINDER: chrono::Duration = chrono::Duration::minutes(10);
/// Ajan servisine bu kadar süre ulaşılamazsa "servis çalışmıyor" (öncesi "bağlanılıyor").
const SERVICE_DOWN_AFTER: Duration = Duration::from_secs(2 * 60);
/// Yeni giriş kodu geldiğinde bildirim en sık bu aralıkla (kod menüde hep günceldir).
const RELOGIN_NOTICE_GAP: Duration = Duration::from_secs(30 * 60);

/// Hatırlatma zamanı gelen toplantılar (iptal edilmemiş, katılınan, 10 dk içinde başlayacak; daha
/// önce hatırlatılmamış): (başlık, gövde). Hatırlatılanlar `seen`e eklenir.
fn due_reminders(
    body: &serde_json::Value,
    now: chrono::DateTime<chrono::Utc>,
    seen: &mut std::collections::HashSet<String>,
) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for m in body["toplantilar"].as_array().into_iter().flatten() {
        let (Some(id), Some(bas), Some(bit)) = (m["id"].as_str(), m["baslangic"].as_str(), m["bitis"].as_str()) else { continue };
        let (Ok(bas), Ok(bit)) = (chrono::DateTime::parse_from_rfc3339(bas), chrono::DateTime::parse_from_rfc3339(bit)) else { continue };
        let kalan = bas.with_timezone(&chrono::Utc) - now;
        if m["iptal"].as_bool() != Some(false) || m["yanitim"] != "KATILIYOR" || kalan <= chrono::Duration::zero() || kalan > MEETING_REMINDER {
            continue;
        }
        if !seen.insert(id.to_owned()) {
            continue;
        }
        let dk = (kalan.num_seconds() + 59) / 60;
        let baslik = tr("{dk} dk sonra toplantı: {baslik}")
            .replace("{dk}", &dk.to_string())
            .replace("{baslik}", m["baslik"].as_str().unwrap_or(tr("Toplantı")));
        // Saat biçimi Ayarlar'daki saat sistemine uyar.
        let fmt = ui_common::time_format();
        let govde = tr("{bas}–{bit} · düzenleyen {ad}")
            .replace("{bas}", &bas.with_timezone(&Local).format(fmt).to_string())
            .replace("{bit}", &bit.with_timezone(&Local).format(fmt).to_string())
            .replace("{ad}", m["duzenleyen"]["ad_soyad"].as_str().unwrap_or("?"));
        out.push((baslik, govde));
    }
    out
}

/// Tepsi menüsünden, simgeden, bildirimlerden ve pencerelerden gelen komutlar.
#[derive(Debug, Clone)]
pub enum TrayCommand {
    /// "Bugünüm" paneli (simgeye sol tık ya da menü); açıksa öne gelir. Sekme verilirse o sekmede açılır.
    Panel(Option<&'static str>),
    /// "Toplantıya giriyorum…" ya da "Toplantıdan çıktım".
    ToggleMeeting,
    OpenWindow(&'static str),
    /// Sabah planı (bugün).
    Plan,
    /// Akşam raporu / günü kapat (bugün).
    Report,
    /// Mesai dışında "Güne başla".
    StartDay,
    /// Stop collecting until "Güne başla".
    Pause,
    /// Saha bildirimi penceresi.
    FieldDay,
    /// "Yeniden giriş yap…": oturum sona erdi; giriş sayfası tarayıcıda açılır.
    Relogin,
    /// "Bu hesapta SyncHUB'ı aç…": bu işletim sistemi hesabında SyncHUB kapalı; ajandan giriş kodu istenir,
    /// kod gelince sayfa tarayıcıda açılır. Kod zaten varsa sayfa yeniden açılır.
    OpenAccount,
    /// "Web hesabım": kişinin web hesabının adresi sunucudan (/agent/account → web_panel) alınır ve
    /// tarayıcıda açılır. Adres pencereden değil sunucudan gelir; yalnızca https adresi açılır.
    OpenWebPanel,
    /// "Şimdi güncelle": ajan bekleyen yeni sürümü hemen kurar (kurulum açık pencereleri kapatır).
    UpdateNow,
    /// Bildirime tıklandı: bildirim okundu sayılır, ana pencere ilgili sekmede açılır.
    OpenNotification { id: Option<String>, sekme: &'static str },
    /// Menü açılıyor: yoklamalar hemen yapılsın.
    Refresh,
    /// "Çıkış": tepsi ve açık pencereler kapanır; ajan servisi arka planda çalışmayı sürdürür.
    Quit,
}

/// Sabah planı "Ertele" ile kapanırsa 30 dk sonra bir kez daha açılır.
const POSTPONE: Duration = Duration::from_secs(30 * 60);

/// Tepsi bu kodla çıkarsa (Çıkış ya da ajanın kapat talebi) systemd kullanıcı birimi yeniden başlatmaz
/// (`RestartPreventExitStatus=75`); tepsi bir sonraki oturum açılışında gelir.
pub const EXIT_CLOSED: i32 = 75;
/// Kapanış bildirimi okunabilsin diye çıkmadan önce beklenen süre (Windows'ta balon simgeyle kalkar).
const CLOSE_NOTICE: Duration = Duration::from_secs(6);

/// Sabah planı: "Ertele" seçilirse 30 dk sonra bir kez daha açılır.
fn open_plan(tarih: String, opener: Opener) {
    tokio::spawn(async move {
        let code = window::run("plan", Some(serde_json::json!({ "tarih": tarih, "ertelenebilir": true })), opener).await.and_then(|r| r.0);
        if code == Some(window::EXIT_POSTPONE) {
            tokio::time::sleep(POSTPONE).await;
            window::run("plan", Some(serde_json::json!({ "tarih": tarih, "ertelenebilir": false })), Opener::Auto).await;
        }
    });
}

/// "Bugünüm" paneli; paneldeki kısayol (ör. "Toplantıya giriyorum") kapanınca komut olarak verilir.
fn open_panel(sekme: Option<&'static str>, toplanti: bool, tx: &mpsc::UnboundedSender<TrayCommand>) {
    let mut data = serde_json::json!({ "toplanti": toplanti });
    // Kayıt beklenirken ajan servisi tepsiye bağlanmaz: pencere "servis çalışmıyor" yerine girişi istesin.
    if tray::registration_pending() {
        data["kayit_bekliyor"] = true.into();
    }
    if let Some(s) = sekme {
        data["sekme"] = s.into();
    }
    let tx = tx.clone();
    tokio::spawn(async move {
        let Some((_, Some(sonuc))) = window::run("durum", Some(data), Opener::User).await else { return };
        if let Some(c) = sonuc["ac"].as_str().and_then(panel_command) {
            let _ = tx.send(c);
        }
    });
}

/// Tepsiyi kapatır: açık pencereler sonlandırılır, varsa bildirim gösterilir, süreç `EXIT_CLOSED` ile biter.
/// Ajan servisi (sistem süreci) etkilenmez.
async fn close_app(tray: Option<&tray::Tray>, notice: Option<(&str, &str)>) -> ! {
    window::SHUTDOWN.notify_waiters();
    match notice {
        Some((baslik, govde)) => {
            tray::notify(tray, baslik, govde, None).await;
            tokio::time::sleep(CLOSE_NOTICE).await;
        }
        // Pencere süreçlerinin sonlandırılmasına fırsat.
        None => tokio::time::sleep(Duration::from_millis(300)).await,
    }
    std::process::exit(EXIT_CLOSED)
}

/// Çıkış bildirimi: tepsi bir sonraki mesai penceresinin başında yeniden açılır.
fn return_notice(at: chrono::DateTime<chrono::Utc>) -> String {
    let fmt = if ui_common::twelve_hour() { "%d.%m %-I:%M %p" } else { "%d.%m %H:%M" };
    tr("Mesai başlayınca ({zaman}) kendiliğinden yeniden açılır.").replace("{zaman}", &at.with_timezone(&Local).format(fmt).to_string())
}

/// systemd kullanıcı birimi olarak mı çalışıyor.
#[cfg(target_os = "linux")]
fn under_systemd() -> bool {
    std::env::var_os("INVOCATION_ID").is_some()
}

/// Linux: Çıkış'tan sonra tepsiyi bir sonraki mesai başında açan geçici systemd kullanıcı zamanlayıcısı
/// (Windows'ta bunu ajan servisi yapar). Oturum kapanınca zamanlayıcı da gider; tepsi zaten oturum
/// açılışında başlar. systemd altında çalışmıyorsa (geliştirme) kurulmaz.
#[cfg(target_os = "linux")]
fn schedule_return(at: chrono::DateTime<chrono::Utc>) {
    const UNIT: &str = "gtts-tepsi-donus";
    if !under_systemd() {
        return;
    }
    let sn = (at - chrono::Utc::now()).num_seconds().max(60);
    // Önceki (henüz çalmamış) zamanlayıcı varsa adı çakışmasın.
    let _ = std::process::Command::new("systemctl").args(["--user", "stop", &format!("{UNIT}.timer")]).output();
    let sonuc = std::process::Command::new("systemd-run")
        .args(["--user", "--quiet", "--collect", &format!("--unit={UNIT}"), &format!("--on-active={sn}s")])
        .args(["--timer-property=AccuracySec=30s", "systemctl", "--user", "start", "gtts-tray.service"])
        .output();
    match sonuc {
        Ok(o) if o.status.success() => tracing::info!(sn, "tepsi mesai başında yeniden açılacak"),
        Ok(o) => tracing::warn!(hata = %String::from_utf8_lossy(&o.stderr), "dönüş zamanlayıcısı kurulamadı"),
        Err(e) => tracing::warn!(error = %e, "dönüş zamanlayıcısı kurulamadı"),
    }
}

/// Paneldeki kısayolun ("ac") tepsi komutu.
fn panel_command(ac: &str) -> Option<TrayCommand> {
    Some(match ac {
        "basla" => TrayCommand::StartDay,
        "toplanti" => TrayCommand::ToggleMeeting,
        "plan" => TrayCommand::Plan,
        "rapor" => TrayCommand::Report,
        "saha" => TrayCommand::FieldDay,
        "izin" => TrayCommand::OpenWindow("izin"),
        "hesap" => TrayCommand::OpenWindow("hesap"),
        "sorun" => TrayCommand::OpenWindow("sorun"),
        "web" => TrayCommand::OpenWebPanel,
        // Durum kontrolündeki düğmeler.
        "giris" => TrayCommand::Relogin,
        "hesap-ac" => TrayCommand::OpenAccount,
        "guncelle" => TrayCommand::UpdateNow,
        _ => return None,
    })
}

/// Hata kaydı (panelde Sistem → Hatalar): tepsinin uyarı ve hataları dakikada bir ajana gider; ajan
/// kendi kaydıyla birlikte sunucuya gönderir (çevrimdışıyken ajanda bekler).
static ERRORS: errors::ErrorBuffer = errors::ErrorBuffer::new("TEPSI");
const ERRORS_TARGET: &str = "gtts_tray::hata_gonderimi";

/// Kullanıcının yerel klasörü (çökme kaydı, Windows günlüğü, tepsinin küçük durum dosyaları): ajanın
/// klasörüne yazma izni yok.
fn user_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let dir = std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("GTTS"));
    #[cfg(not(windows))]
    let dir = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))
        .map(|d| d.join("gtts"));
    let dir = dir?;
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

/// Günlük: Windows'ta kullanıcı klasöründeki dosyaya (konsol yok), başka yerde standart çıktıya
/// (Linux'ta journal). Uyarı ve hatalar ayrıca hata kaydına.
fn init_logging() {
    use tracing_subscriber::prelude::*;
    let filter = tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into());
    let capture = errors::CaptureLayer::new(&ERRORS, &[ERRORS_TARGET]);
    #[cfg(windows)]
    if let Some(log) = user_dir().and_then(|d| log_file::LogFile::open(d.join("tray.log"), log_file::MAX).ok()) {
        tracing_subscriber::registry()
            .with(filter)
            .with(tracing_subscriber::fmt::layer().with_ansi(false).with_writer(log))
            .with(capture)
            .init();
        return;
    }
    tracing_subscriber::registry().with(filter).with(tracing_subscriber::fmt::layer()).with(capture).init();
}

/// Biriken hataları ajana verir; ajana bağlı değilse bir sonraki tura kalır.
async fn send_errors(client: &AgentClient) {
    let list = ERRORS.take();
    if list.is_empty() {
        return;
    }
    match client.api("POST", "/agent/errors", Some(serde_json::json!({ "hatalar": list }))).await {
        Ok((200, _)) => {}
        _ => {
            tracing::debug!(target: ERRORS_TARGET, "hatalar ajana verilemedi; sonra yeniden denenecek");
            ERRORS.restore(list);
        }
    }
}

/// Yeni giriş koduyla yapılacak.
#[derive(Debug, PartialEq, Eq)]
enum ReloginNotice {
    /// Giriş sayfası tarayıcıda açılır ve bildirilir (günde en fazla bir kez).
    Browser,
    /// Yalnızca bildirim; tıklanınca sayfa açılır.
    Balloon,
    /// Bir şey yapılmaz: son bildirim yeni; menüdeki kod güncel.
    Quiet,
}

fn relogin_notice(browser_opened_today: bool, first_code: bool, since_notice: Option<Duration>) -> ReloginNotice {
    if !browser_opened_today {
        ReloginNotice::Browser
    } else if first_code || since_notice.is_none_or(|d| d >= RELOGIN_NOTICE_GAP) {
        ReloginNotice::Balloon
    } else {
        ReloginNotice::Quiet
    }
}

/// Karşılama penceresi (ne kaydedilir, ne kaydedilmez, nerede ne var) bu işletim sistemi hesabında bir kez
/// açılır: bilgisayar kaydından ve giriş yapıldıktan sonra. Klasör yoksa açılmaz (her açılışta tekrar etmesin).
fn welcome_once(sahiplik: &str, tx: &mpsc::UnboundedSender<TrayCommand>) {
    let Some(f) = user_dir().map(|d| d.join("hosgeldin-gosterildi")) else { return };
    if f.exists() || std::fs::write(&f, chrono::Utc::now().to_rfc3339()).is_err() {
        return;
    }
    let (data, tx) = (serde_json::json!({ "sahiplik": sahiplik }), tx.clone());
    tokio::spawn(async move {
        let Some((_, Some(sonuc))) = window::run("hosgeldin", Some(data), Opener::Auto).await else { return };
        if sonuc["ac"] == "bugun" {
            let _ = tx.send(TrayCommand::Panel(None));
        }
    });
}

/// Giriş sayfasının tarayıcıda kendiliğinden açıldığı son gün (tepsi yeniden başlasa da günde bir kez).
fn relogin_day_file() -> Option<PathBuf> {
    user_dir().map(|d| d.join("giris-sayfasi-acildi"))
}

fn browser_opened_on(day: chrono::NaiveDate) -> bool {
    relogin_day_file().and_then(|f| std::fs::read_to_string(f).ok()).is_some_and(|s| s.trim() == day.to_string())
}

fn mark_browser_opened(day: chrono::NaiveDate) {
    if let Some(f) = relogin_day_file() {
        let _ = std::fs::write(f, day.to_string());
    }
}

/// Oturum sona erdi ve ajan yeni giriş kodu aldı: gerekiyorsa sayfa açılır ve kişiye bildirilir.
/// Tarayıcı her kodda değil günde en fazla bir kez açılır; sonraki kodlar bildirimle ve menüyle.
struct Relogin {
    kod: Option<String>,
    last_notice: Option<Instant>,
}

impl Relogin {
    async fn on_status(&mut self, giris: Option<&Login>, tray: Option<&tray::Tray>) {
        let Some(g) = giris else {
            if self.kod.take().is_some() {
                tray::relogin_done(tray).await;
            }
            return;
        };
        if self.kod.as_deref() == Some(g.kod.as_str()) {
            return;
        }
        let first = self.kod.replace(g.kod.clone()).is_none();
        let today = Local::now().date_naive();
        let govde = match relogin_notice(browser_opened_on(today), first, self.last_notice.map(|t| t.elapsed())) {
            ReloginNotice::Browser => {
                mark_browser_opened(today);
                tray::open_url(&g.adres);
                tr("Oturumun sona erdi. Açılan sayfada şirket e-postan ve şifrenle giriş yap (kod {kod}); kayıtların bu bilgisayarda bekliyor.")
            }
            ReloginNotice::Balloon => {
                tr("Oturumun sona erdi. Giriş için buraya ya da menüdeki \"Yeniden giriş yap\"a tıkla (kod {kod}); kayıtların bu bilgisayarda bekliyor.")
            }
            ReloginNotice::Quiet => return,
        };
        tracing::info!("yeniden giriş gerekli; kişiye bildirildi");
        self.last_notice = Some(Instant::now());
        tray::notify(tray, tr("SyncHUB: yeniden giriş gerekli"), &govde.replace("{kod}", &g.kod), Some(TrayCommand::Relogin)).await;
    }
}

/// Ajan durumu → görünüm, boşta eşiği ve yeniden giriş. Ajan servisine 2 dakikadır ulaşılamıyorsa
/// "servis çalışmıyor" gösterilir ve (bilgisayar kaydı beklenmiyorsa) bir kez bildirilir; bağlantı
/// yeniden kurulunca yoklamalar hemen yapılır.
async fn watch_status(
    client: Arc<AgentClient>,
    view: watch::Sender<View>,
    threshold: watch::Sender<u32>,
    tray: Option<tray::Tray>,
    pace: poll::Pace,
    cmd: mpsc::UnboundedSender<TrayCommand>,
) {
    let mut status = client.status.clone();
    let mut welcomed = false;
    // Gün sonu özeti: mesai penceresi kapanınca (gün kapatıldı ya da mesai bitti) günde bir kez.
    let mut was_working = false;
    let mut summary_day: Option<chrono::NaiveDate> = None;
    let mut down_since = Some(Instant::now());
    let mut warned = false;
    let mut relogin = Relogin { kod: None, last_notice: None };
    // SyncHUB bu hesapta kapalıyken: son açılan giriş kodu ve kilidin kalkışını görmek için.
    let mut account_code: Option<String> = None;
    let mut was_locked = false;
    loop {
        let current = status.borrow_and_update().clone();
        match &current {
            Some(s) => {
                threshold.send_if_modified(|t| std::mem::replace(t, s.bosta_esigi_sn) != s.bosta_esigi_sn);
                if down_since.take().is_some() {
                    pace.poke();
                }
                warned = false;
                if s.hesap_kapali {
                    // Hesap açma girişi yalnızca menüden istenir: yeni kod gelince sayfa açılır.
                    if let Some(g) = s.giris.as_ref().filter(|g| account_code.as_deref() != Some(g.kod.as_str())) {
                        account_code = Some(g.kod.clone());
                        tray::open_url(&g.adres);
                    }
                    was_locked = true;
                } else {
                    if std::mem::take(&mut was_locked) {
                        tracing::info!("SyncHUB bu hesapta açıldı");
                        pace.poke();
                        tray::notify(tray.as_ref(), tr("SyncHUB bu hesapta açıldı"), tr("Kayıtların artık bu hesapta da tutuluyor."), None).await;
                    }
                    relogin.on_status(s.giris.as_ref(), tray.as_ref()).await;
                    if s.giris.is_none() && !std::mem::replace(&mut welcomed, true) {
                        welcome_once(&s.sahiplik, &cmd);
                    }
                    let today = chrono::Local::now().date_naive();
                    if std::mem::replace(&mut was_working, s.mesaide) && !s.mesaide && summary_day != Some(today) {
                        summary_day = Some(today);
                        let (c, t) = (client.clone(), tray.clone());
                        tokio::spawn(async move {
                            let al = async |yol| match c.api("GET", yol, None).await {
                                Ok((200, govde)) => govde,
                                _ => serde_json::Value::Null,
                            };
                            let (isler, ozet) = (al("/agent/day/bugun/work").await, al("/agent/day/bugun/summary").await);
                            if let Some(metin) = ui_common::day_summary_text(&isler, &ozet) {
                                tray::notify(t.as_ref(), tr("Bugünün özeti"), &metin, Some(TrayCommand::Panel(None))).await;
                            }
                        });
                    }
                }
            }
            None => {
                down_since.get_or_insert_with(Instant::now);
            }
        }
        view.send_if_modified(|v| {
            let servis_yok = v.servis_yok && current.is_none();
            let changed = v.status != current || v.servis_yok != servis_yok;
            v.status = current;
            v.servis_yok = servis_yok;
            changed
        });
        let deadline = down_since.filter(|_| !view.borrow().servis_yok).map(|t| t + SERVICE_DOWN_AFTER);
        tokio::select! {
            r = status.changed() => if r.is_err() { return },
            () = tokio::time::sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {
                tracing::warn!("ajan servisine 2 dakikadır ulaşılamıyor");
                view.send_modify(|v| v.servis_yok = true);
                if !warned && !tray::registration_pending() {
                    warned = true;
                    tray::notify(tray.as_ref(), tr("SyncHUB servisi çalışmıyor"), tr("Bilgisayarı yeniden başlat; sürerse sistem yöneticisine haber ver."), None).await;
                }
            }
        }
    }
}

/// Dil tercihi ve bildirimler. Sunucu imleçle yalnızca yenileri verir; ilk çağrı yalnızca imleci alır
/// (açılışta eski bildirimler gösterilmez). Toplama penceresi dışında (mesai dışı) gösterilmez.
async fn poll_notifications(client: Arc<AgentClient>, view: watch::Sender<View>, tray: Option<tray::Tray>, pace: poll::Pace) {
    let mut imlec: Option<u64> = None;
    loop {
        let last = Instant::now();
        let connected = client.usable();
        if connected {
            // Ayarlar'daki dil ve saat sistemi: değiştiyse tepsi yeniden çizilir.
            if let Ok((200, p)) = client.api("GET", "/agent/preferences", None).await {
                let dil = ui_common::set_english(p["tercihler"]["dil"] == "en");
                let saat = ui_common::set_twelve_hour(p["tercihler"]["saat_sistemi"] == 12);
                if dil || saat {
                    view.send_modify(|_| {});
                }
            }
            let goster = client.status.borrow().as_ref().is_some_and(|s| !s.hesap_kapali && s.toplaniyor);
            let path = imlec.map_or_else(|| "/agent/notifications".to_owned(), |i| format!("/agent/notifications?sonra={i}"));
            if goster && let Ok((200, body)) = client.api("GET", &path, None).await {
                for b in body["bildirimler"].as_array().into_iter().flatten() {
                    let (baslik, govde) = (b["baslik"].as_str().unwrap_or_default(), b["govde"].as_str().unwrap_or_default());
                    let sekme = ui_common::tab_for(b["baglanti"]["ekran"].as_str(), b["tur"].as_str());
                    let id = b["id"].as_str().map(str::to_owned);
                    tracing::info!(baslik, sekme, "bildirim");
                    tray::notify(tray.as_ref(), baslik, govde, Some(TrayCommand::OpenNotification { id, sekme })).await;
                }
                if let Some(i) = body["imlec"].as_u64() {
                    imlec = Some(i);
                }
            }
        }
        pace.wait(NOTIFICATION_POLL, last, connected).await;
    }
}

/// Planlı toplantı hatırlatmasının toplantıları çekilsin mi: toplama penceresi dışında (mesai dışı) hayır.
fn reminders_wanted(client: &AgentClient) -> bool {
    client.status.borrow().as_ref().is_some_and(|s| !s.hesap_kapali && s.toplaniyor)
}

/// Açık toplantı ve günün toplantıları (hatırlatmalar için) çekilir; hatırlatmalar yerelde, yarım
/// dakikada bir hesaplanır: yoklama seyrekken de toplantıdan 10 dk önce gösterilir.
fn spawn_meetings(client: Arc<AgentClient>, meetings: Arc<Meetings>, tray: Option<tray::Tray>, pace: poll::Pace) {
    let gunun = Arc::new(std::sync::Mutex::new(None::<serde_json::Value>));
    let (fetch_client, fetch_pace, fetch_gunun, fetch_meetings) = (client.clone(), pace.clone(), gunun.clone(), meetings.clone());
    tokio::spawn(async move {
        loop {
            let last = Instant::now();
            let connected = fetch_client.usable();
            if connected {
                fetch_meetings.refresh().await;
            }
            if reminders_wanted(&fetch_client) {
                let bugun = Local::now().date_naive();
                let path = format!("/agent/meetings?baslangic={bugun}&bitis={}", bugun.succ_opt().unwrap_or(bugun));
                if let Ok((200, body)) = fetch_client.api("GET", &path, None).await {
                    *fetch_gunun.lock().expect("kilit") = Some(body);
                }
            }
            fetch_pace.wait(NOTIFICATION_POLL, last, connected).await;
        }
    });
    tokio::spawn(async move {
        let mut seen = std::collections::HashSet::<String>::new();
        let mut tick = tokio::time::interval(REMINDER_TICK);
        loop {
            tick.tick().await;
            meetings.remind(pace.active()).await;
            if !reminders_wanted(&client) {
                continue;
            }
            let due = gunun.lock().expect("kilit").as_ref().map(|body| due_reminders(body, chrono::Utc::now(), &mut seen)).unwrap_or_default();
            for (baslik, govde) in due {
                tracing::info!(baslik, "toplantı hatırlatması");
                tray::notify(tray.as_ref(), &baslik, &govde, Some(TrayCommand::Panel(Some("toplantilar")))).await;
            }
        }
    });
}

/// Toplantı önerileri: başkası bu çalışanı katılımcı eklediyse öneri penceresi açılır (odağı almaz).
async fn poll_suggestions(client: Arc<AgentClient>, pace: poll::Pace) {
    let mut seen = std::collections::HashSet::<String>::new();
    loop {
        let last = Instant::now();
        // Durumun kilidi beklerken tutulmaz: önce değer alınır.
        let connected = client.usable();
        if connected && let Ok((200, body)) = client.api("GET", "/agent/meeting/suggestions", None).await {
            let ids: Vec<String> = body["oneriler"]
                .as_array()
                .map(|a| a.iter().filter_map(|o| o["oneri_id"].as_str().map(str::to_owned)).collect())
                .unwrap_or_default();
            if ids.iter().any(|id| !seen.contains(id)) {
                seen.extend(ids);
                window::open("oneri", None, Opener::Auto);
            }
        }
        pace.wait(SUGGESTION_POLL, last, connected).await;
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    init_logging();
    if let Some(path) = user_dir().map(|d| d.join("tepsi-cokme.json")) {
        for e in errors::take_crashes(&path) {
            ERRORS.add(e);
        }
        errors::install_panic_hook("TEPSI", path);
    }
    #[cfg(target_os = "linux")]
    let panel_requested = std::env::args().skip(1).any(|a| a == "--durum");

    #[cfg(windows)]
    if !tray_windows::single_instance() {
        tracing::info!("bu oturumda tepsi zaten çalışıyor; çıkılıyor");
        return;
    }

    // Linux: tepsiyi hem systemd kullanıcı birimi hem XDG otomatik başlatma başlatabilir.
    #[cfg(target_os = "linux")]
    let Some(mut single) = instance::acquire() else {
        if panel_requested {
            if instance::request_panel() {
                return;
            }
            eprintln!("SyncHUB tepsisine ulaşılamadı");
            std::process::exit(1);
        }
        tracing::info!("bu oturumda tepsi zaten çalışıyor; çıkılıyor");
        // systemd altında yeniden başlatılmasın (RestartPreventExitStatus=75).
        std::process::exit(if under_systemd() { EXIT_CLOSED } else { 0 });
    };

    // Masaüstünün "Başlangıç uygulamaları" ekranında görünsün.
    #[cfg(target_os = "linux")]
    autostart::ensure();

    // Cihaz uzaktan silindiyse (ajan servisi işaret bıraktı) tepsi açılmaz.
    #[cfg(windows)]
    if tray_windows::device_removed() {
        tracing::info!("bu bilgisayarın SyncHUB kaydı yönetici tarafından silindi; tepsi açılmıyor");
        return;
    }

    let client = AgentClient::spawn(client::socket_path());
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<TrayCommand>();
    #[cfg(target_os = "linux")]
    single.serve(cmd_tx.clone());

    // Hata kaydı: dakikada bir ajana.
    let errors_client = client.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        loop {
            tick.tick().await;
            send_errors(&errors_client).await;
        }
    });

    let tray = tray::spawn(cmd_tx.clone()).await;

    // Görünüm: görevler alanlarını günceller; değişince tepsiye verilir (tepsi yalnızca görünen metin
    // değişince yeniden çizer).
    let view = watch::Sender::new(View::default());
    let mut view_rx = view.subscribe();
    let view_tray = tray.clone();
    tokio::spawn(async move {
        loop {
            let v = view_rx.borrow_and_update().clone();
            if let Some(t) = &view_tray {
                t.set_view(v).await;
            }
            if view_rx.changed().await.is_err() {
                return;
            }
        }
    });

    // Ajanın kapat talebi: cihaz uzaktan devre dışı bırakıldı ya da silindi.
    let mut close = client.close.clone();
    let (close_tray, close_view) = (tray.clone(), view.clone());
    tokio::spawn(async move {
        // Ref await boyunca tutulmaz (Send değil): değer hemen kopyalanır.
        let talep = match close.wait_for(Option::is_some).await {
            Ok(t) => t.clone(),
            Err(_) => return,
        };
        let Some((neden, mesaj)) = talep else { return };
        tracing::warn!(?neden, mesaj, "ajan servisi kapat talebi gönderdi; tepsi kapanıyor");
        close_view.send_modify(|v| v.kapaniyor = Some(neden));
        close_app(close_tray.as_ref(), Some(ui_common::close_notice(neden))).await;
    });

    // Boşta algılama → ajan servisi (IDLE_START / IDLE_END) ve yoklama sıklığı.
    let (active_tx, active_rx) = watch::channel(true);
    let pace = poll::Pace::new(active_rx, client.status.clone());
    let (threshold_tx, threshold_rx) = watch::channel(DEFAULT_IDLE_THRESHOLD_SN);
    tokio::spawn(watch_status(client.clone(), view.clone(), threshold_tx, tray.clone(), pace.clone(), cmd_tx.clone()));
    let (idle_tx, mut idle_rx) = mpsc::unbounded_channel();
    idle::spawn(threshold_rx, idle_tx);
    let (idle_client, idle_pace) = (client.clone(), pace.clone());
    tokio::spawn(async move {
        while let Some(change) = idle_rx.recv().await {
            tracing::debug!(?change, "boşta durumu");
            let geri_dondu = matches!(change, IdleChange::Active(_));
            active_tx.send_replace(geri_dondu);
            if geri_dondu {
                // Kişi döndü: bildirimler ve açık toplantı hemen yoklansın.
                idle_pace.poke();
            }
            idle_client.notify_idle(match change {
                IdleChange::Idle(son_girdi) => Request::Bosta { son_girdi },
                IdleChange::Active(zaman) => Request::Dondu { zaman },
            });
        }
    });

    // Mola penceresi: ajan servisi uzun boşta kalma ya da kilitten dönüşte bildirir.
    let mut classify = client.classify.subscribe();
    tokio::spawn(async move {
        while let Ok(araliklar) = classify.recv().await {
            tracing::info!(aralik = araliklar.len(), "mola penceresi açılıyor");
            window::open("mola", serde_json::to_value(&araliklar).ok(), Opener::Auto);
        }
    });

    // Sabah planı ve akşam raporu: kararı sunucu verir (ilk açılış, mesai sonrası uzun kilit).
    let mut windows = client.windows.subscribe();
    tokio::spawn(async move {
        while let Ok((kind, tarih)) = windows.recv().await {
            tracing::info!(?kind, tarih, "pencere açılıyor");
            match kind {
                WindowKind::Plan => open_plan(tarih, Opener::Auto),
                WindowKind::Rapor => window::open("rapor", Some(serde_json::json!({ "tarih": tarih })), Opener::Auto),
            }
        }
    });

    // Açık toplantı: menü ve ipucu.
    let meetings = Meetings::new(client.clone(), tray.clone());
    let mut meeting_rx = meetings.state.subscribe();
    let meeting_view = view.clone();
    tokio::spawn(async move {
        loop {
            let bas = meeting_rx.borrow_and_update().map(|m| m.baslangic);
            meeting_view.send_if_modified(|v| std::mem::replace(&mut v.toplanti, bas) != bas);
            if meeting_rx.changed().await.is_err() {
                return;
            }
        }
    });

    spawn_meetings(client.clone(), meetings.clone(), tray.clone(), pace.clone());
    tokio::spawn(poll_notifications(client.clone(), view.clone(), tray.clone(), pace.clone()));
    tokio::spawn(poll_suggestions(client.clone(), pace.clone()));

    #[cfg(target_os = "linux")]
    if panel_requested {
        let _ = cmd_tx.send(TrayCommand::Panel(None));
    }

    // Menü, simge, bildirim ve pencere komutları. Pencere bekleyen işlemler ayrı görevde çalışır, menü kilitlenmez.
    while let Some(cmd) = cmd_rx.recv().await {
        match cmd {
            TrayCommand::Panel(sekme) => open_panel(sekme, meetings.is_open(), &cmd_tx),
            TrayCommand::ToggleMeeting => meetings.toggle(),
            // Pencere başka bir pencereyi isteyebilir (Hesabım → Sorun bildir).
            TrayCommand::OpenWindow(name) => {
                let tx = cmd_tx.clone();
                // Kayıt beklenirken pencere servise ulaşamamayı arıza sanmasın (izin, hesap, sorun, hakkında
                // pencereleri başka veri almaz).
                let data = tray::registration_pending().then(|| serde_json::json!({ "kayit_bekliyor": true }));
                tokio::spawn(async move {
                    let Some((_, Some(sonuc))) = window::run(name, data, Opener::User).await else { return };
                    if let Some(c) = sonuc["ac"].as_str().and_then(panel_command) {
                        let _ = tx.send(c);
                    }
                });
            }
            TrayCommand::Plan => open_plan("bugun".into(), Opener::User),
            TrayCommand::Report => window::open("rapor", Some(serde_json::json!({ "tarih": "bugun" })), Opener::User),
            TrayCommand::FieldDay => window::open("saha", None, Opener::User),
            TrayCommand::Relogin => {
                let giris = client.status.borrow().as_ref().and_then(|s| s.giris.clone());
                match giris {
                    Some(g) => tray::open_url(&g.adres),
                    None => tracing::info!("yeniden giriş istendi ama bekleyen giriş kodu yok"),
                }
            }
            TrayCommand::OpenAccount => {
                let giris = client.status.borrow().as_ref().filter(|s| s.hesap_kapali).and_then(|s| s.giris.clone());
                match giris {
                    Some(g) => tray::open_url(&g.adres),
                    None => client.open_account(),
                }
            }
            TrayCommand::UpdateNow => {
                client.update_now();
                tray::notify(tray.as_ref(), tr("SyncHUB güncelleniyor"), tr("Birkaç dakika sürer; SyncHUB pencereleri kapanıp yeniden açılır."), None).await;
            }
            TrayCommand::OpenWebPanel => {
                let c = client.clone();
                tokio::spawn(async move {
                    match c.api("GET", "/agent/account", None).await {
                        Ok((200, hesap)) => match hesap["web_panel"].as_str().filter(|a| a.starts_with("https://")) {
                            Some(adres) => tray::open_url(adres),
                            None => tracing::info!("web hesabı adresi tanımlı değil (sunucuda WEB_PANEL_URL)"),
                        },
                        Ok((durum, _)) => tracing::warn!(durum, "web hesabı adresi alınamadı"),
                        Err(e) => tracing::warn!(error = %e, "web hesabı adresi alınamadı"),
                    }
                });
            }
            TrayCommand::OpenNotification { id, sekme } => {
                if let Some(id) = id {
                    let c = client.clone();
                    tokio::spawn(async move {
                        if let Err(e) = c.api("POST", "/agent/notifications/read", Some(serde_json::json!({ "idler": [id] }))).await {
                            tracing::debug!(error = %e, "bildirim okundu işaretlenemedi");
                        }
                    });
                }
                open_panel(Some(sekme), meetings.is_open(), &cmd_tx);
            }
            TrayCommand::Refresh => pace.poke(),
            TrayCommand::Quit => {
                let durum = client.status.borrow().clone();
                // Menü mesai başlamadan önce çizilmiş olabilir.
                if !ui_common::can_quit(durum.as_ref()) {
                    tracing::info!("mesai penceresinde Çıkış yok sayıldı");
                    continue;
                }
                let donus = durum.as_ref().and_then(|s| s.sonraki_mesai);
                #[cfg(target_os = "linux")]
                if let Some(at) = donus {
                    schedule_return(at);
                }
                tracing::info!(donus = ?donus, "çıkış: tepsi kapanıyor; ajan servisi arka planda çalışmayı sürdürüyor");
                let govde = donus.map(return_notice);
                close_app(tray.as_ref(), govde.as_deref().map(|g| (tr("SyncHUB kapatıldı"), g))).await;
            }
            TrayCommand::Pause => {
                let c = client.clone();
                tokio::spawn(async move {
                    match c.api("POST", "/agent/day/bugun/pause", None).await {
                        Ok((200, _)) => tracing::info!("takip duraklatıldı"),
                        Ok((durum, govde)) => tracing::warn!(durum, %govde, "takip duraklatılamadı"),
                        Err(e) => tracing::warn!(error = %e, "takip duraklatılamadı"),
                    }
                });
            }
            TrayCommand::StartDay => {
                let c = client.clone();
                tokio::spawn(async move {
                    match c.api("POST", "/agent/day/bugun/start", None).await {
                        Ok((200, _)) => tracing::info!("güne başlandı"),
                        Ok((durum, govde)) => tracing::warn!(durum, %govde, "güne başlanamadı"),
                        Err(e) => tracing::warn!(error = %e, "güne başlanamadı"),
                    }
                });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toplanti_hatirlatmasi() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-12-02T10:00:00Z").unwrap().to_utc();
        let m = |id: &str, bas: &str, yanit: &str, iptal: bool| {
            serde_json::json!({ "id": id, "baslik": "Sprint", "baslangic": bas, "bitis": "2026-12-02T11:00:00Z",
                "yanitim": yanit, "iptal": iptal, "duzenleyen": { "ad_soyad": "Ali Kaya" } })
        };
        let body = serde_json::json!({ "toplantilar": [
            m("a", "2026-12-02T10:08:00Z", "KATILIYOR", false),
            m("b", "2026-12-02T10:30:00Z", "KATILIYOR", false),
            m("c", "2026-12-02T10:05:00Z", "BEKLIYOR", false),
            m("d", "2026-12-02T10:05:00Z", "KATILIYOR", true),
            m("e", "2026-12-02T09:59:00Z", "KATILIYOR", false),
        ]});
        let mut seen = std::collections::HashSet::new();
        let due = due_reminders(&body, now, &mut seen);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].0, "8 dk sonra toplantı: Sprint");
        assert!(due[0].1.ends_with("düzenleyen Ali Kaya"));
        assert!(due_reminders(&body, now, &mut seen).is_empty(), "bir kez hatırlatılır");
    }

    #[test]
    fn panel_kisayollari() {
        for ac in ["basla", "toplanti", "plan", "rapor", "saha", "izin"] {
            assert!(panel_command(ac).is_some(), "{ac}");
        }
        assert!(panel_command("hakkinda").is_none());
        assert!(matches!(panel_command("izin"), Some(TrayCommand::OpenWindow("izin"))));
        assert!(matches!(panel_command("hesap"), Some(TrayCommand::OpenWindow("hesap"))));
        assert!(matches!(panel_command("sorun"), Some(TrayCommand::OpenWindow("sorun"))));
        assert!(matches!(panel_command("giris"), Some(TrayCommand::Relogin)));
        assert!(matches!(panel_command("hesap-ac"), Some(TrayCommand::OpenAccount)));
        assert!(matches!(panel_command("guncelle"), Some(TrayCommand::UpdateNow)));
    }

    #[test]
    fn yeniden_giris_bildirimi() {
        let dk = |n: u64| Duration::from_secs(n * 60);
        // Tarayıcı günde bir kez kendiliğinden açılır.
        assert_eq!(relogin_notice(false, true, None), ReloginNotice::Browser);
        assert_eq!(relogin_notice(false, false, Some(dk(1))), ReloginNotice::Browser);
        // Sonra her yeni kodda değil: ilk kodda ve en az yarım saat arayla bildirim.
        assert_eq!(relogin_notice(true, true, Some(dk(1))), ReloginNotice::Balloon);
        assert_eq!(relogin_notice(true, false, Some(dk(10))), ReloginNotice::Quiet);
        assert_eq!(relogin_notice(true, false, Some(dk(31))), ReloginNotice::Balloon);
        assert_eq!(relogin_notice(true, false, None), ReloginNotice::Balloon);
    }
}
