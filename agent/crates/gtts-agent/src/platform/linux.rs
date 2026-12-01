//! Linux toplayıcısı (Ubuntu/GNOME, CachyOS/KDE): systemd-logind D-Bus sinyalleri.
//!
//! TODO(1. aşama): `zbus` ile şu sinyaller dinlenecek:
//!
//! - org.freedesktop.login1.Manager.PrepareForSleep(bool)  → SLEEP / WAKE
//! - org.freedesktop.login1.Session `LockedHint` değişimi  → LOCK / UNLOCK
//! - SessionNew / SessionRemoved (kendi oturumumuz için)  → LOGON / LOGOFF
//!
//! GNOME'da ek olarak org.gnome.ScreenSaver.ActiveChanged.

use gtts_agent_core::event::AgentEvent;
use tokio::sync::mpsc::Sender;

pub fn spawn(tx: Sender<AgentEvent>) {
    let _ = tx;
    tracing::warn!("Linux logind toplayıcısı henüz yazılmadı; yalnızca HEARTBEAT gönderilecek");
}
