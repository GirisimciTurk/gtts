//! İşletim sistemine özgü olay toplayıcıları (şartname v2 → Masaüstü ajanı → Toplanan olaylar).
//!
//! | Olay            | Windows                          | macOS                                   | Linux                                   |
//! |-----------------|----------------------------------|-----------------------------------------|-----------------------------------------|
//! | LOGON / LOGOFF  | WTSRegisterSessionNotification   | NSWorkspace session notifications       | systemd-logind (D-Bus)                  |
//! | LOCK / UNLOCK   | WTS_SESSION_LOCK / UNLOCK        | com.apple.screenIsLocked / Unlocked     | logind LockedHint                       |
//! | SLEEP / WAKE    | WM_POWERBROADCAST                | NSWorkspace willSleep / didWake         | logind PrepareForSleep                  |
//!
//! Boşta algılama (IDLE_START / IDLE_END) kullanıcı oturumunda çalışması gerektiği için
//! kullanıcı sürecinde (Tauri) yapılacak.

use gtts_agent_core::event::AgentEvent;
use tokio::sync::mpsc::Sender;

#[cfg(target_os = "linux")]
mod linux;

pub fn spawn_collectors(tx: Sender<AgentEvent>) {
    #[cfg(target_os = "linux")]
    linux::spawn(tx);

    #[cfg(not(target_os = "linux"))]
    {
        let _ = tx;
        tracing::warn!("bu platform için olay toplayıcı henüz yazılmadı; yalnızca HEARTBEAT gönderilecek");
    }
}
