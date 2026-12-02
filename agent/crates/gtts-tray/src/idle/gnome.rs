//! GNOME: Mutter IdleMonitor (son girdiden bu yana ms) ve oturum yöneticisinin boşta engellemesi.
//! Kullanıcının oturum D-Bus'ı kullanılır; boştayken daha sık yoklanır ki dönüş hemen fark edilsin.

use std::time::Duration;

use chrono::Local;
use tokio::sync::{mpsc, watch};

use super::{IdleChange, PollState};

/// Şartname: 15 sn'de bir yoklama.
const POLL: Duration = Duration::from_secs(15);
const POLL_WHILE_IDLE: Duration = Duration::from_secs(2);
/// org.gnome.SessionManager engelleme bayrağı: boşta.
const INHIBIT_IDLE: u32 = 8;

#[zbus::proxy(
    interface = "org.gnome.Mutter.IdleMonitor",
    default_service = "org.gnome.Mutter.IdleMonitor",
    default_path = "/org/gnome/Mutter/IdleMonitor/Core"
)]
trait IdleMonitor {
    fn get_idletime(&self) -> zbus::Result<u64>;
}

#[zbus::proxy(
    interface = "org.gnome.SessionManager",
    default_service = "org.gnome.SessionManager",
    default_path = "/org/gnome/SessionManager"
)]
trait SessionManager {
    fn is_inhibited(&self, flags: u32) -> zbus::Result<bool>;
}

/// GNOME değilse (IdleMonitor yoksa) hemen `Err` döner; çağıran X11'i dener.
pub async fn run(threshold_sn: watch::Receiver<u32>, tx: mpsc::UnboundedSender<IdleChange>) -> Result<(), ()> {
    let conn = match zbus::Connection::session().await {
        Ok(c) => c,
        Err(e) => {
            tracing::info!(error = %e, "oturum D-Bus'ına bağlanılamadı; GNOME boşta algılama yok");
            return Err(());
        }
    };
    let Ok(monitor) = IdleMonitorProxy::new(&conn).await else { return Err(()) };
    if monitor.get_idletime().await.is_err() {
        tracing::info!("Mutter IdleMonitor yok; X11 deneniyor");
        return Err(());
    }
    tracing::info!("boşta algılama: GNOME Mutter IdleMonitor");
    let session = SessionManagerProxy::new(&conn).await.ok();
    let mut state = PollState::default();
    loop {
        if let Ok(idle_ms) = monitor.get_idletime().await {
            let inhibited = match &session {
                Some(s) => s.is_inhibited(INHIBIT_IDLE).await.unwrap_or(false),
                None => false,
            };
            let threshold_ms = u64::from(*threshold_sn.borrow()) * 1000;
            if let Some(change) = state.update(idle_ms, threshold_ms, inhibited, Local::now().fixed_offset())
                && tx.send(change).is_err()
            {
                return Ok(());
            }
        }
        tokio::time::sleep(if state.is_idle() { POLL_WHILE_IDLE } else { POLL }).await;
    }
}
