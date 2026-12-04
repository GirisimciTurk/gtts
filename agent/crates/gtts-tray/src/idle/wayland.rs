//! Wayland `ext-idle-notify-v1`: bileşimci, eşik süresince girdi olmazsa `idled`, girdi gelince
//! `resumed` gönderir. `get_idle_notification` uygulamaların boşta engellemelerine (video, sunum)
//! uyar. COSMIC, KDE (KWin) ve wlroots tabanlı bileşimciler destekler; GNOME desteklemez.
//!
//! Wayland bağlantısı kendi iş parçacığında çalışır; eşik değişince bildirim yeniden kurulur.
//! İş parçacığı yalnızca bileşimciden olay geldiğinde ya da eşik değiştiğinde/tepsi kapanırken
//! (eventfd ile) uyanır; boşta beklerken hiç uyanmaz.

use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

use chrono::{Local, TimeDelta};
use tokio::sync::{mpsc, watch};
use wayland_client::{
    Connection, Dispatch, EventQueue, QueueHandle,
    globals::{GlobalListContents, registry_queue_init},
    protocol::{wl_registry::WlRegistry, wl_seat::WlSeat},
};
use wayland_protocols::ext::idle_notify::v1::client::{
    ext_idle_notification_v1::{self, ExtIdleNotificationV1},
    ext_idle_notifier_v1::ExtIdleNotifierV1,
};

use super::IdleChange;


struct State {
    tx: mpsc::UnboundedSender<IdleChange>,
    timeout_ms: u32,
    idle: bool,
}

impl Dispatch<WlRegistry, GlobalListContents> for State {
    fn event(_: &mut Self, _: &WlRegistry, _: <WlRegistry as wayland_client::Proxy>::Event, _: &GlobalListContents, _: &Connection, _: &QueueHandle<Self>) {}
}

impl Dispatch<WlSeat, ()> for State {
    fn event(_: &mut Self, _: &WlSeat, _: <WlSeat as wayland_client::Proxy>::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {}
}

impl Dispatch<ExtIdleNotifierV1, ()> for State {
    fn event(_: &mut Self, _: &ExtIdleNotifierV1, _: <ExtIdleNotifierV1 as wayland_client::Proxy>::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {}
}

impl Dispatch<ExtIdleNotificationV1, ()> for State {
    fn event(state: &mut Self, _: &ExtIdleNotificationV1, event: ext_idle_notification_v1::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {
        let now = Local::now().fixed_offset();
        match event {
            ext_idle_notification_v1::Event::Idled if !state.idle => {
                state.idle = true;
                // Bileşimci eşik dolunca bildirir: son girdi eşik kadar öncedir.
                let _ = state.tx.send(IdleChange::Idle(now - TimeDelta::milliseconds(i64::from(state.timeout_ms))));
            }
            ext_idle_notification_v1::Event::Resumed if state.idle => {
                state.idle = false;
                let _ = state.tx.send(IdleChange::Active(now));
            }
            _ => {}
        }
    }
}

/// Bileşimci protokolü sunmuyorsa hata döner (çağıran başka arka uca geçer).
pub fn spawn(threshold_sn: watch::Receiver<u32>, tx: mpsc::UnboundedSender<IdleChange>) -> anyhow::Result<()> {
    let conn = Connection::connect_to_env()?;
    let (globals, queue) = registry_queue_init::<State>(&conn)?;
    let qh = queue.handle();
    let seat: WlSeat = globals.bind(&qh, 1..=9, ())?;
    let notifier: ExtIdleNotifierV1 = globals.bind(&qh, 1..=2, ())?;

    // Eşik değişince ya da tepsi kapanırken iş parçacığını uyandıran eventfd.
    // SAFETY: eventfd yeni bir dosya tanımlayıcısı döner (ya da -1); sahipliği OwnedFd'ye geçer.
    let raw = unsafe { libc::eventfd(0, libc::EFD_CLOEXEC | libc::EFD_NONBLOCK) };
    if raw < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let wake = unsafe { OwnedFd::from_raw_fd(raw) };
    let waker = wake.try_clone()?;
    let mut changes = threshold_sn.clone();
    let closing = tx.clone();
    tokio::spawn(async move {
        loop {
            let done = tokio::select! {
                r = changes.changed() => r.is_err(),
                () = closing.closed() => true,
            };
            let one: u64 = 1;
            // SAFETY: 8 baytlık değer eventfd'ye yazılır.
            unsafe { libc::write(waker.as_raw_fd(), (&raw const one).cast(), 8) };
            if done {
                break;
            }
        }
    });

    std::thread::Builder::new()
        .name("gtts-idle-wayland".into())
        .spawn(move || run(queue, qh, seat, notifier, threshold_sn, tx, wake))?;
    Ok(())
}

fn run(
    mut queue: EventQueue<State>,
    qh: QueueHandle<State>,
    seat: WlSeat,
    notifier: ExtIdleNotifierV1,
    threshold_sn: watch::Receiver<u32>,
    tx: mpsc::UnboundedSender<IdleChange>,
    wake: OwnedFd,
) {
    let mut current = (*threshold_sn.borrow()).max(1);
    let mut state = State { tx, timeout_ms: current * 1000, idle: false };
    let mut notification = notifier.get_idle_notification(state.timeout_ms, &seat, &qh, ());

    loop {
        if queue.flush().is_err() || queue.dispatch_pending(&mut state).is_err() {
            return tracing::warn!("Wayland bağlantısı koptu; boşta algılama durdu");
        }
        if let Some(guard) = queue.prepare_read() {
            let mut pfd = [
                libc::pollfd { fd: guard.connection_fd().as_raw_fd(), events: libc::POLLIN, revents: 0 },
                libc::pollfd { fd: wake.as_raw_fd(), events: libc::POLLIN, revents: 0 },
            ];
            // SAFETY: iki geçerli pollfd ve uzunluk; süre sınırı yok (olay ya da uyandırma beklenir).
            let ready = unsafe { libc::poll(pfd.as_mut_ptr(), 2, -1) };
            if pfd[1].revents & libc::POLLIN != 0 {
                let mut sayac = 0u64;
                // SAFETY: eventfd sayacı 8 baytlık değere okunur (sıfırlanır).
                unsafe { libc::read(wake.as_raw_fd(), (&raw mut sayac).cast(), 8) };
            }
            // Kopan bağlantıda (HUP/ERR) okuma hata verir ve döngü biter; boşa dönmez.
            if ready > 0 && pfd[0].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
                if guard.read().is_err() {
                    return tracing::warn!("Wayland bağlantısı koptu; boşta algılama durdu");
                }
            } else {
                drop(guard);
            }
        }
        if queue.dispatch_pending(&mut state).is_err() || state.tx.is_closed() {
            return;
        }

        // Eşik değişti (sunucu ayarı): bildirim yeni sürelerle yeniden kurulur.
        let wanted = (*threshold_sn.borrow()).max(1);
        if wanted != current {
            current = wanted;
            notification.destroy();
            if state.idle {
                state.idle = false;
                let _ = state.tx.send(IdleChange::Active(Local::now().fixed_offset()));
            }
            state.timeout_ms = current * 1000;
            notification = notifier.get_idle_notification(state.timeout_ms, &seat, &qh, ());
            tracing::info!(esik_sn = current, "boşta eşiği güncellendi");
        }
    }
}
