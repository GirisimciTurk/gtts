//! Linux toplayıcısı (Ubuntu/GNOME, CachyOS/KDE, COSMIC): systemd-logind D-Bus arayüzü.
//!
//! | Olay           | Kaynak                                                        |
//! |----------------|---------------------------------------------------------------|
//! | LOGON / LOGOFF | `Manager.SessionNew` / `SessionRemoved` (yerel grafik oturum)  |
//! | LOCK / UNLOCK  | `Session.LockedHint` özelliğinin değişmesi                     |
//! | SLEEP / WAKE   | `Manager.PrepareForSleep(true/false)`                          |
//!
//! Ekran kilitleyicisi LockedHint'i ayarlar (GNOME Shell, KDE kscreenlocker, COSMIC). Uykudan
//! önce SLEEP olayının kuyruğa yazılabilmesi için logind'den bir "delay" kilidi alınır ve olay
//! yazıldıktan sonra bırakılır. Sistem servisi olarak çalışır; sistem veri yoluna bağlanır.
//! Boşta algılama (IDLE_START/END) kullanıcı oturumunda, Tauri sürecinde yapılacak.

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use futures_util::StreamExt;
use gtts_agent_core::{
    event::AgentEvent,
    presence::{Signal, Tracker},
};
use tokio::{sync::mpsc, task::JoinHandle};

use crate::accounts::{Accounts, unix_account};
use zbus::{Connection, OwnedFd, OwnedObjectPath};

#[zbus::proxy(
    interface = "org.freedesktop.login1.Manager",
    default_service = "org.freedesktop.login1",
    default_path = "/org/freedesktop/login1"
)]
trait Manager {
    #[allow(clippy::type_complexity)]
    fn list_sessions(&self) -> zbus::Result<Vec<(String, u32, String, String, OwnedObjectPath)>>;

    fn inhibit(&self, what: &str, who: &str, why: &str, mode: &str) -> zbus::Result<OwnedFd>;

    #[zbus(signal)]
    fn prepare_for_sleep(&self, start: bool) -> zbus::Result<()>;

    #[zbus(signal)]
    fn session_new(&self, session_id: String, object_path: OwnedObjectPath) -> zbus::Result<()>;

    #[zbus(signal)]
    fn session_removed(&self, session_id: String, object_path: OwnedObjectPath) -> zbus::Result<()>;
}

#[zbus::proxy(interface = "org.freedesktop.login1.Session", default_service = "org.freedesktop.login1")]
trait Session {
    #[zbus(property)]
    fn class(&self) -> zbus::Result<String>;

    #[zbus(property, name = "Type")]
    fn kind(&self) -> zbus::Result<String>;

    #[zbus(property)]
    fn remote(&self) -> zbus::Result<bool>;

    #[zbus(property)]
    fn active(&self) -> zbus::Result<bool>;

    #[zbus(property)]
    fn locked_hint(&self) -> zbus::Result<bool>;

    #[zbus(property)]
    fn user(&self) -> zbus::Result<(u32, OwnedObjectPath)>;
}

/// Uykudan önce SLEEP olayının kuyruğa yazılması için tanınan süre (logind en fazla
/// InhibitDelayMaxSec, varsayılan 5 sn bekler).
const SLEEP_FLUSH: Duration = Duration::from_millis(500);
const RECONNECT: Duration = Duration::from_secs(10);

pub fn spawn(tx: mpsc::Sender<AgentEvent>, present: Arc<AtomicBool>, accounts: Arc<Accounts>) {
    tokio::spawn(async move {
        loop {
            match run(&tx, &present, &accounts).await {
                Ok(()) => return, // olay kanalı kapandı: ajan duruyor
                Err(e) => {
                    present.store(false, Ordering::Relaxed);
                    tracing::warn!(error = %e, "logind bağlantısı koptu; yeniden bağlanılacak");
                }
            }
            tokio::time::sleep(RECONNECT).await;
        }
    });
}

/// Yerel bir grafik kullanıcı oturumu mu (SSH, TTY ve giriş ekranı oturumları sayılmaz).
fn is_graphical(class: &str, kind: &str, remote: bool) -> bool {
    class == "user" && matches!(kind, "x11" | "wayland" | "mir") && !remote
}

async fn sleep_inhibitor(manager: &ManagerProxy<'_>) -> Option<OwnedFd> {
    match manager.inhibit("sleep", "SyncHUB ajanı", "Uyku olayını kaydetmek için", "delay").await {
        Ok(fd) => Some(fd),
        Err(e) => {
            tracing::warn!(error = %e, "uyku kilidi alınamadı; SLEEP olayı kaybolabilir");
            None
        }
    }
}

/// Bir oturumun özelliklerini okur ve kilit/ön plan değişikliklerini izler. SyncHUB'ın kapalı olduğu hesabın
/// oturumu, hesap açılana kadar izlenmez; açılınca açık oturum olarak eklenir (LOGON yazılmaz).
fn watch_session(
    conn: Connection,
    id: String,
    path: OwnedObjectPath,
    initial: bool,
    signals: mpsc::UnboundedSender<Signal>,
    accounts: Arc<Accounts>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let result: zbus::Result<()> = async {
            let session = SessionProxy::builder(&conn).path(path).build().await?;
            let graphical = is_graphical(&session.class().await?, &session.kind().await?, session.remote().await?);
            let mut initial = initial;
            if graphical {
                let account = unix_account(session.user().await?.0);
                let mut changed = accounts.subscribe();
                if !accounts.allows(&account) {
                    tracing::info!(oturum = %id, hesap = %account, "SyncHUB bu hesapta kapalı; oturum izlenmiyor");
                    while !accounts.allows(&account) {
                        if changed.changed().await.is_err() {
                            return Ok(());
                        }
                    }
                    initial = true;
                }
            }
            let _ = signals.send(Signal::SessionAppeared {
                id: id.clone(),
                graphical,
                active: session.active().await?,
                locked: session.locked_hint().await?,
                initial,
            });
            if !graphical {
                return Ok(());
            }
            let mut locked = session.receive_locked_hint_changed().await;
            let mut active = session.receive_active_changed().await;
            loop {
                tokio::select! {
                    Some(c) = locked.next() => {
                        if let Ok(v) = c.get().await {
                            let _ = signals.send(Signal::LockedChanged { id: id.clone(), locked: v });
                        }
                    }
                    Some(c) = active.next() => {
                        if let Ok(v) = c.get().await {
                            let _ = signals.send(Signal::ActiveChanged { id: id.clone(), active: v });
                        }
                    }
                    else => return Ok(()),
                }
            }
        }
        .await;
        if let Err(e) = result {
            tracing::debug!(oturum = %id, error = %e, "oturum izlenemedi");
        }
    })
}

async fn run(tx: &mpsc::Sender<AgentEvent>, present: &AtomicBool, accounts: &Arc<Accounts>) -> zbus::Result<()> {
    let conn = Connection::system().await?;
    let manager = ManagerProxy::new(&conn).await?;

    // Önce sinyallere abone ol, sonra mevcut oturumları listele: arada açılan oturum kaçmaz.
    let mut sleep_signals = manager.receive_prepare_for_sleep().await?;
    let mut new_sessions = manager.receive_session_new().await?;
    let mut removed_sessions = manager.receive_session_removed().await?;
    let mut inhibitor = sleep_inhibitor(&manager).await;

    let (sig_tx, mut sig_rx) = mpsc::unbounded_channel::<Signal>();
    let mut watchers: HashMap<String, JoinHandle<()>> = HashMap::new();
    for (id, _uid, _user, _seat, path) in manager.list_sessions().await? {
        watchers.insert(id.clone(), watch_session(conn.clone(), id, path, true, sig_tx.clone(), accounts.clone()));
    }
    tracing::info!(oturum = watchers.len(), "logind toplayıcısı başladı");

    let mut tracker = Tracker::new();
    loop {
        let signal = tokio::select! {
            Some(s) = sleep_signals.next() => Signal::PrepareForSleep(s.args()?.start),
            Some(s) = new_sessions.next() => {
                let args = s.args()?;
                let id = args.session_id.clone();
                watchers.insert(id.clone(), watch_session(conn.clone(), id, args.object_path.clone(), false, sig_tx.clone(), accounts.clone()));
                continue;
            }
            Some(s) = removed_sessions.next() => {
                let id = s.args()?.session_id.clone();
                if let Some(w) = watchers.remove(&id) {
                    w.abort();
                }
                // Kanal sıralı: izleyicinin daha önce gönderdiği bildirimler bundan önce işlenir.
                Signal::SessionGone { id }
            }
            Some(s) = sig_rx.recv() => s,
            else => return Err(zbus::Error::Failure("logind sinyal akışı kapandı".into())),
        };

        let sleeping = matches!(signal, Signal::PrepareForSleep(true));
        let waking = matches!(signal, Signal::PrepareForSleep(false));
        for tip in tracker.apply(signal) {
            tracing::debug!(olay = tip.as_str(), "oturum olayı");
            if tx.send(AgentEvent::now(tip)).await.is_err() {
                return Ok(());
            }
        }
        present.store(tracker.present(), Ordering::Relaxed);

        if sleeping {
            // Olay kuyruğa yazılsın, sonra uykuya izin ver.
            tokio::time::sleep(SLEEP_FLUSH).await;
            inhibitor = None;
        } else if waking && inhibitor.is_none() {
            inhibitor = sleep_inhibitor(&manager).await;
        }
    }
}

/// Kullanıcının bu bilgisayarda yerel bir grafik oturumu var mı (tepsi kanalı yetkisi).
pub async fn uid_has_local_session(uid: u32) -> bool {
    let check = async {
        let conn = Connection::system().await?;
        let manager = ManagerProxy::new(&conn).await?;
        for (_, session_uid, _, _, path) in manager.list_sessions().await? {
            if session_uid != uid {
                continue;
            }
            let s = SessionProxy::builder(&conn).path(path).build().await?;
            if is_graphical(&s.class().await?, &s.kind().await?, s.remote().await?) {
                return Ok::<bool, zbus::Error>(true);
            }
        }
        Ok(false)
    };
    check.await.unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn yalnizca_yerel_grafik_oturumlar() {
        assert!(is_graphical("user", "wayland", false));
        assert!(is_graphical("user", "x11", false));
        assert!(!is_graphical("user", "tty", false)); // SSH / konsol
        assert!(!is_graphical("greeter", "wayland", false)); // giriş ekranı
        assert!(!is_graphical("user", "x11", true)); // uzak masaüstü
    }
}
