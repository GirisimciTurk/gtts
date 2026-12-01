//! GTTS ajanı — kullanıcı süreci (tepsi). Şartname v2 → Masaüstü ajanı → Süreç yapısı.
//!
//! Kullanıcı oturumunda sürekli çalışır: tepsi simgesi ve menüsü, boşta algılama ve ajan servisiyle
//! (sistem süreci) yerel soket bağlantısı. Sunucuya doğrudan bağlanmaz. Web motoru içermez: bekleme
//! belleği düşük kalır (iki süreç toplamı 60 MB sınırı). Pencereler (`gtts-ui`) gerektiğinde ayrı
//! süreç olarak başlatılır ve kapanınca biter.

mod client;
mod idle;
#[cfg(target_os = "linux")]
mod tray_linux;

use std::sync::Arc;

use chrono::Local;
use gtts_agent_core::ipc::Request;
use tokio::sync::{mpsc, watch};

use crate::{client::AgentClient, idle::IdleChange};

const DEFAULT_IDLE_THRESHOLD_SN: u32 = 15 * 60;

/// Tepsi menüsünden gelen komutlar.
#[derive(Debug, Clone, Copy)]
pub enum TrayCommand {
    ToggleMeeting,
    OpenWindow(&'static str),
}

/// Pencere sürecini başlatır (`gtts-ui`, tepsiyle aynı klasörde). Pencere kapanınca süreç biter.
fn open_window(name: &str) {
    let exe = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.join(if cfg!(windows) { "gtts-ui.exe" } else { "gtts-ui" })));
    let Some(exe) = exe else { return };
    match tokio::process::Command::new(&exe).arg(name).kill_on_drop(false).spawn() {
        Ok(mut child) => {
            tokio::spawn(async move {
                let _ = child.wait().await;
            });
        }
        Err(e) => tracing::warn!(error = %e, exe = %exe.display(), "pencere açılamadı"),
    }
}

/// Toplantıyı başlatır ya da bitirir; başarılıysa yeni açık toplantı kimliğini döner.
async fn toggle_meeting(client: &AgentClient, open: Option<uuid::Uuid>) -> Option<Option<uuid::Uuid>> {
    let zaman = Local::now().fixed_offset().to_rfc3339();
    let (body, next) = match open {
        None => {
            let id = uuid::Uuid::new_v4();
            (serde_json::json!({ "islem": "BASLAT", "toplanti_id": id, "zaman": zaman, "katilimcilar": [] }), Some(id))
        }
        Some(id) => (serde_json::json!({ "islem": "BITIR", "toplanti_id": id, "zaman": zaman }), None),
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

    // Mola penceresi bildirimleri (pencere sonraki adımda; şimdilik günlüğe).
    let mut classify = client.classify.subscribe();
    tokio::spawn(async move {
        while let Ok(araliklar) = classify.recv().await {
            tracing::info!(aralik = araliklar.len(), "mola penceresi açılmalı");
        }
    });

    // Menü komutları.
    let mut meeting: Option<uuid::Uuid> = None;
    let client: Arc<AgentClient> = client;
    while let Some(cmd) = cmd_rx.recv().await {
        match cmd {
            TrayCommand::ToggleMeeting => {
                if let Some(next) = toggle_meeting(&client, meeting).await {
                    meeting = next;
                    #[cfg(target_os = "linux")]
                    if let Some(h) = &tray {
                        h.update(|t: &mut tray_linux::GttsTray| t.meeting_open = next.is_some()).await;
                    }
                }
            }
            TrayCommand::OpenWindow(name) => open_window(name),
        }
    }
}
