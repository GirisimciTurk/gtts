//! GTTS ajanı — kullanıcı süreci (tepsi). Şartname v2 → Masaüstü ajanı → Süreç yapısı.
//!
//! Kullanıcı oturumunda sürekli çalışır: tepsi simgesi ve menüsü, boşta algılama ve ajan servisiyle
//! (sistem süreci) yerel soket bağlantısı. Sunucuya doğrudan bağlanmaz. Web motoru içermez: bekleme
//! belleği düşük kalır (iki süreç toplamı 60 MB sınırı). Pencereler (`gtts-ui`) gerektiğinde ayrı
//! süreç olarak başlatılır ve kapanınca biter.

mod idle;
#[cfg(target_os = "linux")]
mod tray_linux;

use std::sync::Arc;

use chrono::Local;
use gtts_agent_core::{event::WindowKind, ipc::Request};
use tokio::sync::{mpsc, watch};

use gtts_agent_core::client::{self, AgentClient};

use crate::idle::IdleChange;

const DEFAULT_IDLE_THRESHOLD_SN: u32 = 15 * 60;
const SUGGESTION_POLL: std::time::Duration = std::time::Duration::from_secs(5 * 60);

/// Tepsi menüsünden gelen komutlar.
#[derive(Debug, Clone, Copy)]
pub enum TrayCommand {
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
}

/// Pencere süreci "ertele" ile kapanırsa bu kodla çıkar (sabah planı: 30 dk sonra bir kez daha).
pub const EXIT_POSTPONE: i32 = 10;
pub const POSTPONE: std::time::Duration = std::time::Duration::from_secs(30 * 60);

/// Açık pencereler: aynı pencere iki kez açılmaz.
static OPEN: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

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
            cmd.arg(name).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
            if let Some(d) = data {
                cmd.arg(d.to_string());
            }
            match cmd.output().await {
                Ok(out) => {
                    let value = String::from_utf8_lossy(&out.stdout)
                        .lines()
                        .rev()
                        .find_map(|l| serde_json::from_str::<serde_json::Value>(l).ok());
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

#[tokio::main(flavor = "current_thread")]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();

    let client = AgentClient::spawn(client::socket_path());
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<TrayCommand>();

    #[cfg(target_os = "linux")]
    let tray = {
        use ksni::TrayMethods;
        let t = tray_linux::GttsTray { status: None, meeting_open: false, cmd: cmd_tx.clone() };
        match t.spawn().await {
            Ok(handle) => Some(handle),
            Err(e) => {
                tracing::warn!(error = %e, "tepsi simgesi gösterilemedi (StatusNotifierItem yok); boşta algılama çalışmaya devam ediyor");
                None
            }
        }
    };
    #[cfg(not(target_os = "linux"))]
    {
        let _ = &cmd_tx;
        tracing::warn!("bu platformda tepsi simgesi henüz yok");
    }

    // Durum → tepsi; boşta eşiği → algılayıcı.
    let (threshold_tx, threshold_rx) = watch::channel(DEFAULT_IDLE_THRESHOLD_SN);
    let mut status = client.status.clone();
    #[cfg(target_os = "linux")]
    let status_tray = tray.clone();
    tokio::spawn(async move {
        loop {
            let current = status.borrow_and_update().clone();
            if let Some(s) = &current {
                threshold_tx.send_if_modified(|t| std::mem::replace(t, s.bosta_esigi_sn) != s.bosta_esigi_sn);
            }
            #[cfg(target_os = "linux")]
            if let Some(h) = &status_tray {
                h.update(|t: &mut tray_linux::GttsTray| t.status = current.clone()).await;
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

    // Menü komutları.
    // Açık toplantı; kilit aynı anda iki başlat/bitir işlemini önler. İşlem pencere beklediği için
    // ayrı görevde çalışır, menü kilitlenmez.
    let meeting = Arc::new(tokio::sync::Mutex::new(None::<uuid::Uuid>));
    let client: Arc<AgentClient> = client;
    while let Some(cmd) = cmd_rx.recv().await {
        match cmd {
            TrayCommand::ToggleMeeting => {
                let Ok(mut guard) = meeting.clone().try_lock_owned() else { continue };
                let client = client.clone();
                #[cfg(target_os = "linux")]
                let tray = tray.clone();
                tokio::spawn(async move {
                    if let Some(next) = toggle_meeting(&client, *guard).await {
                        *guard = next;
                        #[cfg(target_os = "linux")]
                        if let Some(h) = &tray {
                            h.update(|t: &mut tray_linux::GttsTray| t.meeting_open = next.is_some()).await;
                        }
                    }
                });
            }
            TrayCommand::OpenWindow(name) => open_window(name, None),
            TrayCommand::Plan => open_plan("bugun".into()),
            TrayCommand::Report => open_window("rapor", Some(serde_json::json!({ "tarih": "bugun" }))),
            TrayCommand::FieldDay => open_window("saha", None),
            TrayCommand::StartDay => match client.api("POST", "/agent/day/bugun/start", None).await {
                Ok((200, _)) => tracing::info!("güne başlandı"),
                Ok((durum, govde)) => tracing::warn!(durum, %govde, "güne başlanamadı"),
                Err(e) => tracing::warn!(error = %e, "güne başlanamadı"),
            },
        }
    }
}
