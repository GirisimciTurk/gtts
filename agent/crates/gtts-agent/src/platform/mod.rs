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

use std::sync::{Arc, atomic::AtomicBool};

use crate::accounts::Accounts;

use gtts_agent_core::event::AgentEvent;
use tokio::sync::mpsc::Sender;

#[cfg(windows)]
pub mod account_windows;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
mod netinfo_linux;
#[cfg(windows)]
mod netinfo_windows;
#[cfg(windows)]
pub mod pipe;
#[cfg(windows)]
pub mod tray_launch;
#[cfg(windows)]
pub mod windows;

/// Kullanıcının bu bilgisayarda yerel grafik oturumu var mı (tepsi kanalına bağlanma yetkisi).
#[cfg(unix)]
pub async fn uid_has_local_session(uid: u32) -> bool {
    #[cfg(target_os = "linux")]
    return linux::uid_has_local_session(uid).await;
    #[cfg(not(target_os = "linux"))]
    {
        let _ = uid;
        false // TODO: macOS (SCDynamicStore konsol kullanıcısı)
    }
}

/// Varsayılan ağ geçidinin MAC adresi (ofis doğrulaması); okunamazsa `None`.
pub fn gateway_mac() -> Option<String> {
    #[cfg(target_os = "linux")]
    return netinfo_linux::gateway_mac();
    #[cfg(windows)]
    return netinfo_windows::gateway_mac();
    #[cfg(not(any(target_os = "linux", windows)))]
    None // TODO: macOS `route get default` + ARP
}

/// Toplayıcıları başlatır. Dönen bayrak, kullanıcının bilgisayar başında olabileceğini
/// (ön planda, kilidi açık bir oturum var ve uykuda değil) gösterir; HEARTBEAT yalnızca
/// bu bayrak açıkken gönderilir.
/// Yalnızca SyncHUB'ın açık olduğu hesapların (`accounts`) oturumları izlenir; başka hesabın oturumu, kilidi
/// ve açılışı çalışana yazılmaz. Bir hesap sonradan açılırsa açık oturumu o andan izlenir.
pub fn spawn_collectors(tx: Sender<AgentEvent>, accounts: Arc<Accounts>) -> Arc<AtomicBool> {
    #[cfg(target_os = "linux")]
    {
        let present = Arc::new(AtomicBool::new(false));
        linux::spawn(tx, present.clone(), accounts);
        present
    }

    #[cfg(windows)]
    {
        let present = Arc::new(AtomicBool::new(false));
        windows::spawn(tx, present.clone(), accounts);
        present
    }

    #[cfg(not(any(target_os = "linux", windows)))]
    {
        let _ = (tx, accounts);
        tracing::warn!("bu platform için olay toplayıcı henüz yazılmadı; yalnızca HEARTBEAT gönderilecek");
        Arc::new(AtomicBool::new(true))
    }
}
