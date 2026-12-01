//! Windows tepsi simgesi (bildirim alanı). Simge ve menü kendi iş parçacığında, o iş parçacığının
//! Win32 mesaj döngüsüyle yaşar; güncellemeler kanal + WM_APP iletisiyle aktarılır. Web motoru yok.

use std::sync::mpsc as std_mpsc;

use gtts_agent_core::ipc::Status;
use tokio::sync::mpsc;
use tray_icon::{
    Icon, TrayIcon, TrayIconBuilder,
    menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem},
};
use windows_sys::Win32::{
    System::Threading::GetCurrentThreadId,
    UI::WindowsAndMessaging::{DispatchMessageW, GetMessageW, MSG, PM_NOREMOVE, PeekMessageW, PostThreadMessageW, TranslateMessage, WM_APP},
};

use crate::{
    TrayCommand,
    ui_common::{can_start_day, clock_rgba, status_text},
};

enum Update {
    Status(Option<Status>),
    Meeting(bool),
}

#[derive(Clone)]
pub struct Tray {
    tx: std_mpsc::Sender<Update>,
    thread_id: u32,
}

impl Tray {
    fn post(&self, u: Update) {
        if self.tx.send(u).is_ok() {
            // SAFETY: iş parçacığının mesaj kuyruğu başlangıçta oluşturuldu.
            unsafe { PostThreadMessageW(self.thread_id, WM_APP, 0, 0) };
        }
    }

    pub async fn set_status(&self, status: Option<Status>) {
        self.post(Update::Status(status));
    }

    pub async fn set_meeting(&self, open: bool) {
        self.post(Update::Meeting(open));
    }
}

fn icon(active: bool) -> Option<Icon> {
    Icon::from_rgba(clock_rgba(32, active), 32, 32).ok()
}

fn command(id: &str) -> Option<TrayCommand> {
    Some(match id {
        "basla" => TrayCommand::StartDay,
        "toplanti" => TrayCommand::ToggleMeeting,
        "plan" => TrayCommand::Plan,
        "rapor" => TrayCommand::Report,
        "saha" => TrayCommand::FieldDay,
        "izin" => TrayCommand::OpenWindow("izin"),
        "hakkinda" => TrayCommand::OpenWindow("hakkinda"),
        _ => return None,
    })
}

fn menu(status: Option<&Status>, meeting_open: bool) -> Menu {
    let connected = status.is_some();
    let menu = Menu::new();
    let _ = menu.append(&MenuItem::with_id("durum", status_text(status), false, None));
    let _ = menu.append(&PredefinedMenuItem::separator());
    if can_start_day(status) {
        let _ = menu.append(&MenuItem::with_id("basla", "Güne başla", true, None));
    }
    let meeting = if meeting_open { "Toplantı bitti" } else { "Toplantıya giriyorum…" };
    let _ = menu.append_items(&[
        &MenuItem::with_id("toplanti", meeting, connected, None),
        &MenuItem::with_id("plan", "Sabah planı…", connected, None),
        &MenuItem::with_id("rapor", "Akşam raporu / Günü kapat…", connected, None),
        &MenuItem::with_id("saha", "Saha bildirimi…", connected, None),
        &MenuItem::with_id("izin", "İzin talebi…", connected, None),
        &PredefinedMenuItem::separator(),
        &MenuItem::with_id("hakkinda", "GTTS hakkında", true, None),
    ]);
    menu
}

fn build(status: Option<&Status>, meeting_open: bool) -> anyhow::Result<TrayIcon> {
    let mut b = TrayIconBuilder::new().with_tooltip(status_text(status)).with_menu(Box::new(menu(status, meeting_open)));
    if let Some(i) = icon(status.is_some_and(|s| s.toplaniyor)) {
        b = b.with_icon(i);
    }
    Ok(b.build()?)
}

pub async fn spawn(cmd: mpsc::UnboundedSender<TrayCommand>) -> Option<Tray> {
    MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |e: MenuEvent| {
        if let Some(c) = command(e.id.as_ref()) {
            let _ = cmd.send(c);
        }
    })));
    let (tx, rx) = std_mpsc::channel::<Update>();
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<Option<u32>>();
    std::thread::Builder::new()
        .name("gtts-tepsi".into())
        .spawn(move || {
            let mut msg: MSG = unsafe { std::mem::zeroed() };
            // SAFETY: PeekMessage bu iş parçacığının mesaj kuyruğunu oluşturur.
            unsafe { PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_NOREMOVE) };
            let (mut status, mut meeting_open) = (None::<Status>, false);
            let tray = match build(None, false) {
                Ok(t) => t,
                Err(e) => {
                    tracing::warn!(error = %e, "tepsi simgesi oluşturulamadı");
                    let _ = ready_tx.send(None);
                    return;
                }
            };
            let _ = ready_tx.send(Some(unsafe { GetCurrentThreadId() }));
            // SAFETY: standart Win32 mesaj döngüsü; tepsi penceresinin iletileri buradan dağıtılır.
            while unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) } > 0 {
                if msg.message == WM_APP && msg.hwnd.is_null() {
                    for u in rx.try_iter() {
                        match u {
                            Update::Status(s) => status = s,
                            Update::Meeting(m) => meeting_open = m,
                        }
                    }
                    let _ = tray.set_icon(icon(status.as_ref().is_some_and(|s| s.toplaniyor)));
                    let _ = tray.set_tooltip(Some(status_text(status.as_ref())));
                    tray.set_menu(Some(Box::new(menu(status.as_ref(), meeting_open))));
                    continue;
                }
                unsafe {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
        })
        .ok()?;
    let thread_id = ready_rx.await.ok()??;
    Some(Tray { tx, thread_id })
}
