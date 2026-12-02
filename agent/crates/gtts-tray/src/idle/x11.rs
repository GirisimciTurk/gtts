//! X11 (GNOME dışı masaüstleri: XFCE, MATE, Cinnamon, KDE X11): MIT-SCREEN-SAVER eklentisinin
//! "son girdiden bu yana ms" değeri (XScreenSaverQueryInfo). Saf Rust X11 istemcisi kullanılır;
//! libXss gerekmez. Boşta engellemesi: org.freedesktop.PowerManagement.Inhibit (XFCE güç yöneticisi,
//! KDE) varsa ona bakılır; video oynatıcılar ekran koruyucuyu bu arayüzle engeller.

use std::{sync::Arc, time::Duration};

use chrono::Local;
use tokio::sync::{mpsc, watch};
use x11rb::{connection::Connection, protocol::screensaver::ConnectionExt as _, rust_connection::RustConnection};

use super::{IdleChange, PollState};

/// Şartname: 15 sn'de bir yoklama.
const POLL: Duration = Duration::from_secs(15);
const POLL_WHILE_IDLE: Duration = Duration::from_secs(2);

#[zbus::proxy(
    interface = "org.freedesktop.PowerManagement.Inhibit",
    default_service = "org.freedesktop.PowerManagement.Inhibit",
    default_path = "/org/freedesktop/PowerManagement/Inhibit"
)]
trait PowerInhibit {
    fn has_inhibit(&self) -> zbus::Result<bool>;
}

/// Son girdiden bu yana geçen süre (ms).
pub fn idle_ms(conn: &RustConnection, root: u32) -> anyhow::Result<u64> {
    Ok(u64::from(conn.screensaver_query_info(root)?.reply()?.ms_since_user_input))
}

/// X sunucusuna bağlanır ve eklentiyi dener; yoksa hata.
pub fn connect() -> anyhow::Result<(Arc<RustConnection>, u32)> {
    let (conn, screen) = RustConnection::connect(None)?;
    let root = conn.setup().roots.get(screen).map(|s| s.root).ok_or_else(|| anyhow::anyhow!("X ekranı yok"))?;
    idle_ms(&conn, root).map_err(|e| anyhow::anyhow!("MIT-SCREEN-SAVER kullanılamıyor: {e}"))?;
    Ok((Arc::new(conn), root))
}

pub async fn run(threshold_sn: watch::Receiver<u32>, tx: mpsc::UnboundedSender<IdleChange>) {
    let (conn, root) = match connect() {
        Ok(c) => c,
        Err(e) => return tracing::warn!(error = %e, "X11 boşta süresi okunamıyor; bu masaüstünde boşta algılama desteklenmiyor"),
    };
    tracing::info!("boşta algılama: X11 MIT-SCREEN-SAVER");
    let session = zbus::Connection::session().await.ok();
    let inhibit = match &session {
        Some(c) => PowerInhibitProxy::new(c).await.ok(),
        None => None,
    };
    let mut state = PollState::default();
    loop {
        let c = conn.clone();
        match tokio::task::spawn_blocking(move || idle_ms(&c, root)).await {
            Ok(Ok(ms)) => {
                let inhibited = match &inhibit {
                    Some(p) => p.has_inhibit().await.unwrap_or(false),
                    None => false,
                };
                let threshold_ms = u64::from(*threshold_sn.borrow()) * 1000;
                if let Some(change) = state.update(ms, threshold_ms, inhibited, Local::now().fixed_offset())
                    && tx.send(change).is_err()
                {
                    return;
                }
            }
            Ok(Err(e)) => return tracing::warn!(error = %e, "X sunucusu bağlantısı koptu; boşta algılama durdu"),
            Err(e) => return tracing::warn!(error = %e, "boşta süresi okunamadı"),
        }
        tokio::time::sleep(if state.is_idle() { POLL_WHILE_IDLE } else { POLL }).await;
    }
}

#[cfg(test)]
mod tests {
    /// Yalnızca X oturumunda (ya da Xwayland'da): `cargo test -p gtts-tray -- --ignored`.
    #[test]
    #[ignore = "X sunucusu gerekir"]
    fn bosta_suresi_okunur() {
        let (conn, root) = super::connect().expect("X bağlantısı");
        let ms = super::idle_ms(&conn, root).expect("boşta süresi");
        assert!(ms < 24 * 3600 * 1000);
    }
}
