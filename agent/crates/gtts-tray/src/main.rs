//! GTTS ajanı — kullanıcı süreci (tepsi). Şartname v2 → Masaüstü ajanı → Süreç yapısı.
//!
//! Kullanıcı oturumunda sürekli çalışır: tepsi simgesi ve menüsü, boşta algılama ve ajan servisiyle
//! (sistem süreci) yerel soket bağlantısı. Sunucuya doğrudan bağlanmaz. Web motoru içermez: bekleme
//! belleği düşük kalır (iki süreç toplamı 60 MB sınırı). Pencereler (`gtts-ui`) gerektiğinde ayrı
//! süreç olarak başlatılır ve kapanınca biter.

// Windows'ta konsol penceresi açılmasın (oturum açılışında başlatılır).
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod idle;
#[cfg(target_os = "linux")]
mod tray_linux;
#[cfg(target_os = "linux")]
use tray_linux as tray;
#[cfg(windows)]
mod tray_windows;
#[cfg(windows)]
use tray_windows as tray;
mod ui_common;

/// Tepsi simgesi henüz olmayan platformlar (macOS).
#[cfg(not(any(target_os = "linux", windows)))]
mod tray {
    #[derive(Clone)]
    pub struct Tray;

    impl Tray {
        pub async fn set_status(&self, _: Option<gtts_agent_core::ipc::Status>) {}
        pub async fn set_meeting(&self, _: bool) {}
    }

    pub async fn spawn(_: tokio::sync::mpsc::UnboundedSender<crate::TrayCommand>) -> Option<Tray> {
        tracing::warn!("bu platformda tepsi simgesi henüz yok");
        None
    }

    pub async fn notify(_: Option<&Tray>, baslik: &str, _: &str) {
        tracing::info!(baslik, "bildirim (bu platformda masaüstü bildirimi henüz yok)");
    }
}

use std::sync::Arc;

use chrono::Local;
use gtts_agent_core::{
    errors,
    event::WindowKind,
    ipc::{CloseReason, Request},
};
use tokio::sync::{mpsc, watch};

use gtts_agent_core::client::{self, AgentClient};

use crate::idle::IdleChange;

const DEFAULT_IDLE_THRESHOLD_SN: u32 = 15 * 60;
const SUGGESTION_POLL: std::time::Duration = std::time::Duration::from_secs(5 * 60);
/// Yeni bildirimler (yöneticiye istisnalar, İK'ya hatırlatmalar) dakikada bir çekilir.
const NOTIFICATION_POLL: std::time::Duration = std::time::Duration::from_secs(60);
/// Kabul edilen planlı toplantı bu kadar önce hatırlatılır.
const MEETING_REMINDER: chrono::Duration = chrono::Duration::minutes(10);

/// Hatırlatma zamanı gelen toplantılar (iptal edilmemiş, katılınan, 10 dk içinde başlayacak; daha
/// önce hatırlatılmamış): (id, başlık, gövde). Hatırlatılanlar `seen`e eklenir.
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
        let baslik = ui_common::tr("{dk} dk sonra toplantı: {baslik}")
            .replace("{dk}", &dk.to_string())
            .replace("{baslik}", m["baslik"].as_str().unwrap_or(ui_common::tr("Toplantı")));
        // Saat biçimi Ayarlar'daki saat sistemine uyar.
        let fmt = if ui_common::twelve_hour() { "%-I:%M %p" } else { "%H:%M" };
        let govde = ui_common::tr("{bas}–{bit} · düzenleyen {ad}")
            .replace("{bas}", &bas.with_timezone(&Local).format(fmt).to_string())
            .replace("{bit}", &bit.with_timezone(&Local).format(fmt).to_string())
            .replace("{ad}", m["duzenleyen"]["ad_soyad"].as_str().unwrap_or("?"));
        out.push((baslik, govde));
    }
    out
}

/// Tepsi menüsünden gelen komutlar.
#[derive(Debug, Clone, Copy)]
pub enum TrayCommand {
    /// "Bugünüm" paneli (simgeye sol tık ya da menü).
    Panel,
    ToggleMeeting,
    OpenWindow(&'static str),
    /// Sabah planı (bugün).
    Plan,
    /// Akşam raporu / günü kapat (bugün).
    Report,
    /// Kişisel cihazda "Güne başla".
    StartDay,
    /// Saha bildirimi penceresi.
    FieldDay,
    /// "Çıkış": tepsi ve açık pencereler kapanır; ajan servisi arka planda çalışmayı sürdürür.
    Quit,
}

/// Pencere süreci "ertele" ile kapanırsa bu kodla çıkar (sabah planı: 30 dk sonra bir kez daha).
pub const EXIT_POSTPONE: i32 = 10;
pub const POSTPONE: std::time::Duration = std::time::Duration::from_secs(30 * 60);

/// Tepsi bu kodla çıkarsa (Çıkış ya da ajanın kapat talebi) systemd kullanıcı birimi yeniden başlatmaz
/// (`RestartPreventExitStatus=75`); tepsi bir sonraki oturum açılışında gelir.
pub const EXIT_CLOSED: i32 = 75;
/// Kapanış bildirimi okunabilsin diye çıkmadan önce beklenen süre (Windows'ta balon simgeyle kalkar).
const CLOSE_NOTICE: std::time::Duration = std::time::Duration::from_secs(6);

/// Açık pencereler: aynı pencere iki kez açılmaz.
static OPEN: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
/// Kapanışta açık pencere süreçlerini sonlandırır (bkz. `run_window`).
static SHUTDOWN: tokio::sync::Notify = tokio::sync::Notify::const_new();

/// Pencere sürecini başlatır (`gtts-ui`, tepsiyle aynı klasörde); kapanınca çıkış kodunu ve
/// pencerenin verdiği sonucu (standart çıktıdaki JSON) döner. Pencere zaten açıksa None.
async fn run_window(name: &str, data: Option<serde_json::Value>) -> Option<(Option<i32>, Option<serde_json::Value>)> {
    {
        let mut open = OPEN.lock().expect("kilit");
        if open.iter().any(|n| n == name) {
            return None;
        }
        open.push(name.to_owned());
    }
    let exe = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.join(if cfg!(windows) { "gtts-ui.exe" } else { "gtts-ui" })));
    let result = match exe {
        Some(exe) => {
            let mut cmd = tokio::process::Command::new(&exe);
            // Tepsi kapanırken pencere de kapanır: bekleyen çıktı future'ı düşünce süreç sonlandırılır.
            // Standart hata yalnızca pencere beklenmedik biçimde kapanırsa hata kaydına eklenir.
            cmd.arg(name).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
            if let Some(d) = data {
                cmd.arg(d.to_string());
            }
            let output = tokio::select! {
                out = cmd.output() => out,
                () = SHUTDOWN.notified() => Err(std::io::Error::other("tepsi kapanıyor")),
            };
            match output {
                Ok(out) => {
                    let value = String::from_utf8_lossy(&out.stdout)
                        .lines()
                        .rev()
                        .find_map(|l| serde_json::from_str::<serde_json::Value>(l).ok());
                    if !matches!(out.status.code(), Some(0 | EXIT_POSTPONE)) {
                        let stderr = String::from_utf8_lossy(&out.stderr);
                        let son = stderr.char_indices().rev().nth(3000).map_or(&*stderr, |(i, _)| &stderr[i..]);
                        tracing::warn!(pencere = name, durum = %out.status, son_satirlar = son.trim(), "pencere beklenmedik biçimde kapandı");
                    }
                    (out.status.code(), value)
                }
                Err(e) => {
                    tracing::warn!(error = %e, exe = %exe.display(), "pencere açılamadı");
                    (None, None)
                }
            }
        }
        None => (None, None),
    };
    OPEN.lock().expect("kilit").retain(|n| n != name);
    Some(result)
}

fn open_window(name: &'static str, data: Option<serde_json::Value>) {
    tokio::spawn(async move {
        run_window(name, data).await;
    });
}

/// Sabah planı: "Ertele" seçilirse 30 dk sonra bir kez daha açılır.
fn open_plan(tarih: String) {
    tokio::spawn(async move {
        let code = run_window("plan", Some(serde_json::json!({ "tarih": tarih, "ertelenebilir": true }))).await.and_then(|r| r.0);
        if code == Some(EXIT_POSTPONE) {
            tokio::time::sleep(POSTPONE).await;
            run_window("plan", Some(serde_json::json!({ "tarih": tarih, "ertelenebilir": false }))).await;
        }
    });
}

/// Tepsiyi kapatır: açık pencereler sonlandırılır, varsa bildirim gösterilir, süreç `EXIT_CLOSED` ile biter.
/// Ajan servisi (sistem süreci) etkilenmez.
async fn close_app(tray: Option<&tray::Tray>, notice: Option<(&str, &str)>) -> ! {
    SHUTDOWN.notify_waiters();
    match notice {
        Some((baslik, govde)) => {
            tray::notify(tray, baslik, govde).await;
            tokio::time::sleep(CLOSE_NOTICE).await;
        }
        // Pencere süreçlerinin sonlandırılmasına fırsat.
        None => tokio::time::sleep(std::time::Duration::from_millis(300)).await,
    }
    std::process::exit(EXIT_CLOSED)
}

/// Çıkış bildirimi: tepsi bir sonraki mesai penceresinin başında yeniden açılır.
fn return_notice(at: chrono::DateTime<chrono::Utc>) -> String {
    let fmt = if ui_common::twelve_hour() { "%d.%m %-I:%M %p" } else { "%d.%m %H:%M" };
    ui_common::tr("Mesai başlayınca ({zaman}) kendiliğinden yeniden açılır.")
        .replace("{zaman}", &at.with_timezone(&chrono::Local).format(fmt).to_string())
}

/// Linux: Çıkış'tan sonra tepsiyi bir sonraki mesai başında açan geçici systemd kullanıcı zamanlayıcısı
/// (Windows'ta bunu ajan servisi yapar). Oturum kapanınca zamanlayıcı da gider; tepsi zaten oturum
/// açılışında başlar. systemd altında çalışmıyorsa (geliştirme) kurulmaz.
#[cfg(target_os = "linux")]
fn schedule_return(at: chrono::DateTime<chrono::Utc>) {
    const UNIT: &str = "gtts-tepsi-donus";
    if std::env::var_os("INVOCATION_ID").is_none() {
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

/// Ajanın kapat talebinin bildirimi.
fn close_notice(neden: CloseReason) -> (&'static str, &'static str) {
    match neden {
        CloseReason::DevreDisi => (
            ui_common::tr("GTTS bu bilgisayarda durduruldu"),
            ui_common::tr("Yönetici bu cihazı devre dışı bıraktı; kayıt yapılmıyor. Yeniden etkinleştirilirse GTTS kendiliğinden devam eder."),
        ),
        CloseReason::Silindi => (
            ui_common::tr("GTTS bu bilgisayardan kaldırıldı"),
            ui_common::tr("Yönetici bu cihazın kaydını sildi; bu bilgisayardaki GTTS kimliği silindi ve kayıt durdu."),
        ),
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
        _ => return None,
    })
}

/// Toplantıyı başlatır (katılımcı penceresinden sonra) ya da bitirir; başarılıysa yeni açık toplantı kimliğini döner.
async fn toggle_meeting(client: &AgentClient, open: Option<uuid::Uuid>) -> Option<Option<uuid::Uuid>> {
    let (body, next) = match open {
        None => {
            // Katılımcı seçimi; pencere kapatılırsa (Vazgeç) toplantı başlamaz.
            let (_, Some(sonuc)) = run_window("toplanti", None).await? else { return None };
            let katilimcilar = sonuc.get("katilimcilar").cloned().unwrap_or_else(|| serde_json::json!([]));
            let id = uuid::Uuid::new_v4();
            let zaman = Local::now().fixed_offset().to_rfc3339();
            (serde_json::json!({ "islem": "BASLAT", "toplanti_id": id, "zaman": zaman, "katilimcilar": katilimcilar }), Some(id))
        }
        Some(id) => (serde_json::json!({ "islem": "BITIR", "toplanti_id": id, "zaman": Local::now().fixed_offset().to_rfc3339() }), None),
    };
    match client.api("POST", "/agent/meeting", Some(body)).await {
        Ok((200, _)) => Some(next),
        Ok((durum, govde)) => {
            tracing::warn!(durum, %govde, "toplantı kaydedilemedi");
            None
        }
        Err(e) => {
            tracing::warn!(error = %e, "toplantı kaydedilemedi");
            None
        }
    }
}

/// Hata kaydı (panelde Sistem → Hatalar): tepsinin uyarı ve hataları dakikada bir ajana gider; ajan
/// kendi kaydıyla birlikte sunucuya gönderir (çevrimdışıyken ajanda bekler).
static ERRORS: errors::ErrorBuffer = errors::ErrorBuffer::new("TEPSI");
const ERRORS_TARGET: &str = "gtts_tray::hata_gonderimi";

/// Tepsinin çökme kaydı: kullanıcının yerel klasöründe (ajanın klasörüne yazma izni yok).
fn crash_file() -> Option<std::path::PathBuf> {
    #[cfg(windows)]
    let dir = std::env::var_os("LOCALAPPDATA").map(|d| std::path::PathBuf::from(d).join("GTTS"));
    #[cfg(not(windows))]
    let dir = std::env::var_os("XDG_CACHE_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".cache")))
        .map(|d| d.join("gtts"));
    let dir = dir?;
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir.join("tepsi-cokme.json"))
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

#[tokio::main(flavor = "current_thread")]
async fn main() {
    {
        use tracing_subscriber::prelude::*;
        tracing_subscriber::registry()
            .with(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
            .with(tracing_subscriber::fmt::layer())
            .with(errors::CaptureLayer::new(&ERRORS, &[ERRORS_TARGET]))
            .init();
    }
    if let Some(path) = crash_file() {
        for e in errors::take_crashes(&path) {
            ERRORS.add(e);
        }
        errors::install_panic_hook("TEPSI", path);
    }

    #[cfg(windows)]
    if !tray_windows::single_instance() {
        tracing::info!("bu oturumda tepsi zaten çalışıyor; çıkılıyor");
        return;
    }

    // Cihaz uzaktan silindiyse (ajan servisi işaret bıraktı) tepsi açılmaz.
    #[cfg(windows)]
    if tray_windows::device_removed() {
        tracing::info!("bu bilgisayarın GTTS kaydı yönetici tarafından silindi; tepsi açılmıyor");
        return;
    }

    let client = AgentClient::spawn(client::socket_path());
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<TrayCommand>();

    // Hata kaydı: dakikada bir ajana.
    let errors_client = client.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(60));
        loop {
            tick.tick().await;
            send_errors(&errors_client).await;
        }
    });

    let tray = tray::spawn(cmd_tx.clone()).await;

    // Ajanın kapat talebi: cihaz uzaktan devre dışı bırakıldı ya da silindi.
    let mut close = client.close.clone();
    let close_tray = tray.clone();
    tokio::spawn(async move {
        // Ref await boyunca tutulmaz (Send değil): değer hemen kopyalanır.
        let talep = match close.wait_for(Option::is_some).await {
            Ok(t) => t.clone(),
            Err(_) => return,
        };
        let Some((neden, mesaj)) = talep else { return };
        tracing::warn!(?neden, mesaj, "ajan servisi kapat talebi gönderdi; tepsi kapanıyor");
        close_app(close_tray.as_ref(), Some(close_notice(neden))).await;
    });

    // Durum → tepsi; boşta eşiği → algılayıcı.
    let (threshold_tx, threshold_rx) = watch::channel(DEFAULT_IDLE_THRESHOLD_SN);
    let mut status = client.status.clone();
    let status_tray = tray.clone();
    tokio::spawn(async move {
        loop {
            let current = status.borrow_and_update().clone();
            if let Some(s) = &current {
                threshold_tx.send_if_modified(|t| std::mem::replace(t, s.bosta_esigi_sn) != s.bosta_esigi_sn);
            }
            if let Some(t) = &status_tray {
                t.set_status(current.clone()).await;
            }
            if status.changed().await.is_err() {
                return;
            }
        }
    });

    // Boşta algılama → ajan servisi (IDLE_START / IDLE_END).
    let (idle_tx, mut idle_rx) = mpsc::unbounded_channel();
    idle::spawn(threshold_rx, idle_tx);
    let idle_client = client.clone();
    tokio::spawn(async move {
        while let Some(change) = idle_rx.recv().await {
            tracing::debug!(?change, "boşta durumu");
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
            open_window("mola", serde_json::to_value(&araliklar).ok());
        }
    });

    // Sabah planı ve akşam raporu: kararı sunucu verir (ilk açılış, mesai sonrası uzun kilit).
    let mut windows = client.windows.subscribe();
    tokio::spawn(async move {
        while let Ok((kind, tarih)) = windows.recv().await {
            tracing::info!(?kind, tarih, "pencere açılıyor");
            match kind {
                WindowKind::Plan => open_plan(tarih),
                WindowKind::Rapor => open_window("rapor", Some(serde_json::json!({ "tarih": tarih }))),
            }
        }
    });

    // Toplantı önerileri: başkası bu çalışanı katılımcı eklediyse öneri penceresi açılır (5 dk'da bir yoklanır).
    let suggest_client = client.clone();
    tokio::spawn(async move {
        let mut seen = std::collections::HashSet::<String>::new();
        let mut tick = tokio::time::interval(SUGGESTION_POLL);
        loop {
            tick.tick().await;
            if suggest_client.status.borrow().is_none() {
                continue;
            }
            let Ok((200, body)) = suggest_client.api("GET", "/agent/meeting/suggestions", None).await else { continue };
            let ids: Vec<String> = body["oneriler"]
                .as_array()
                .map(|a| a.iter().filter_map(|o| o["oneri_id"].as_str().map(str::to_owned)).collect())
                .unwrap_or_default();
            if ids.iter().any(|id| !seen.contains(id)) {
                seen.extend(ids);
                open_window("oneri", None);
            }
        }
    });

    // Bildirimler: sunucu imleçle yalnızca yenileri verir; ilk çağrı yalnızca imleci alır (açılışta eski
    // bildirimler gösterilmez). Kişisel cihazda toplama penceresi dışında gösterilmez.
    let notify_client = client.clone();
    let notify_tray = tray.clone();
    tokio::spawn(async move {
        let mut imlec: Option<u64> = None;
        let mut tick = tokio::time::interval(NOTIFICATION_POLL);
        loop {
            tick.tick().await;
            // Ayarlar'daki dil ve saat sistemi: değiştiyse menü yeniden çizilir.
            if let Ok((200, p)) = notify_client.api("GET", "/agent/preferences", None).await {
                let dil = ui_common::set_english(p["tercihler"]["dil"] == "en");
                let saat = ui_common::set_twelve_hour(p["tercihler"]["saat_sistemi"] == 12);
                if dil || saat {
                    let simdiki = notify_client.status.borrow().clone();
                    if let Some(t) = &notify_tray {
                        t.set_status(simdiki).await;
                    }
                }
            }
            let goster = notify_client.status.borrow().as_ref().is_some_and(|s| s.sahiplik != "KISISEL" || s.toplaniyor);
            if !goster {
                continue;
            }
            let path = imlec.map_or_else(|| "/agent/notifications".to_owned(), |i| format!("/agent/notifications?sonra={i}"));
            let Ok((200, body)) = notify_client.api("GET", &path, None).await else { continue };
            for b in body["bildirimler"].as_array().into_iter().flatten() {
                let (baslik, govde) = (b["baslik"].as_str().unwrap_or_default(), b["govde"].as_str().unwrap_or_default());
                tracing::info!(baslik, "bildirim");
                tray::notify(notify_tray.as_ref(), baslik, govde).await;
            }
            if let Some(i) = body["imlec"].as_u64() {
                imlec = Some(i);
            }
        }
    });

    // Planlı toplantı hatırlatması: kabul edilen toplantıdan 10 dk önce masaüstü bildirimi (dakikada bir yoklanır).
    let remind_client = client.clone();
    let remind_tray = tray.clone();
    tokio::spawn(async move {
        let mut seen = std::collections::HashSet::<String>::new();
        let mut tick = tokio::time::interval(NOTIFICATION_POLL);
        loop {
            tick.tick().await;
            if remind_client.status.borrow().as_ref().is_none_or(|s| s.sahiplik == "KISISEL" && !s.toplaniyor) {
                continue;
            }
            let bugun = Local::now().date_naive();
            let path = format!("/agent/meetings?baslangic={bugun}&bitis={}", bugun.succ_opt().unwrap_or(bugun));
            let Ok((200, body)) = remind_client.api("GET", &path, None).await else { continue };
            for (baslik, govde) in due_reminders(&body, chrono::Utc::now(), &mut seen) {
                tracing::info!(baslik, "toplantı hatırlatması");
                tray::notify(remind_tray.as_ref(), &baslik, &govde).await;
            }
        }
    });

    // Menü komutları.
    // Açık toplantı; kilit aynı anda iki başlat/bitir işlemini önler. İşlem pencere beklediği için
    // ayrı görevde çalışır, menü kilitlenmez.
    let meeting = Arc::new(tokio::sync::Mutex::new(None::<uuid::Uuid>));
    let client: Arc<AgentClient> = client;
    while let Some(cmd) = cmd_rx.recv().await {
        match cmd {
            TrayCommand::Panel => {
                // Toplantı işlemi sürüyorsa (kilitli) düğme "giriyorum" olarak kalır.
                let toplanti = meeting.try_lock().is_ok_and(|m| m.is_some());
                let tx = cmd_tx.clone();
                tokio::spawn(async move {
                    let Some((_, Some(sonuc))) = run_window("durum", Some(serde_json::json!({ "toplanti": toplanti }))).await else { return };
                    if let Some(c) = sonuc["ac"].as_str().and_then(panel_command) {
                        let _ = tx.send(c);
                    }
                });
            }
            TrayCommand::ToggleMeeting => {
                let Ok(mut guard) = meeting.clone().try_lock_owned() else { continue };
                let client = client.clone();
                let tray = tray.clone();
                tokio::spawn(async move {
                    if let Some(next) = toggle_meeting(&client, *guard).await {
                        *guard = next;
                        if let Some(t) = &tray {
                            t.set_meeting(next.is_some()).await;
                        }
                    }
                });
            }
            // Pencere başka bir pencereyi isteyebilir (Hesabım → Sorun bildir).
            TrayCommand::OpenWindow(name) => {
                let tx = cmd_tx.clone();
                tokio::spawn(async move {
                    let Some((_, Some(sonuc))) = run_window(name, None).await else { return };
                    if let Some(c) = sonuc["ac"].as_str().and_then(panel_command) {
                        let _ = tx.send(c);
                    }
                });
            }
            TrayCommand::Plan => open_plan("bugun".into()),
            TrayCommand::Report => open_window("rapor", Some(serde_json::json!({ "tarih": "bugun" }))),
            TrayCommand::FieldDay => open_window("saha", None),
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
                close_app(tray.as_ref(), govde.as_deref().map(|g| (ui_common::tr("GTTS kapatıldı"), g))).await;
            }
            TrayCommand::StartDay => match client.api("POST", "/agent/day/bugun/start", None).await {
                Ok((200, _)) => tracing::info!("güne başlandı"),
                Ok((durum, govde)) => tracing::warn!(durum, %govde, "güne başlanamadı"),
                Err(e) => tracing::warn!(error = %e, "güne başlanamadı"),
            },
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
    }
}
