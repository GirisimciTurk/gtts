//! Windows tepsi simgesi (bildirim alanı). Simge ve menü kendi iş parçacığında, o iş parçacığının
//! Win32 mesaj döngüsüyle yaşar; güncellemeler kanal + WM_APP iletisiyle aktarılır. Web motoru yok.
//! Masaüstü bildirimi: gizli bir pencereye bağlı geçici bir bildirim alanı simgesinin balonu
//! (Windows 10/11 bunu bildirim olarak gösterir); simge 15 sn sonra kaldırılır.

use std::sync::mpsc as std_mpsc;

use gtts_agent_core::ipc::Status;
use tokio::sync::mpsc;
use tray_icon::{
    Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent,
    menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem},
};
use windows_sys::Win32::{
    Foundation::{ERROR_ALREADY_EXISTS, GetLastError, HWND},
    System::Threading::{CreateMutexW, GetCurrentThreadId},
    UI::{
        Shell::{NIF_ICON, NIF_INFO, NIIF_INFO, NIM_ADD, NIM_DELETE, NIM_MODIFY, NOTIFYICONDATAW, Shell_NotifyIconW},
        WindowsAndMessaging::{
            CreateWindowExW, DispatchMessageW, GetMessageW, IDI_INFORMATION, KillTimer, LoadIconW, MSG, PM_NOREMOVE, PeekMessageW,
            PostThreadMessageW, SetTimer, TranslateMessage, WM_APP, WM_TIMER,
        },
    },
};

use crate::{
    TrayCommand,
    ui_common::{can_start_day, logo_rgba, status_text, tr},
};

enum Update {
    Status(Option<Status>),
    Meeting(bool),
    Notify(String, String),
}

/// Balon simgesinin ekranda kalma süresi.
const BALLOON_MS: u32 = 15_000;
const BALLOON_ID: u32 = 0x6754;

/// UTF-16 alanına sığdırır (sonda NUL).
fn fill(dst: &mut [u16], s: &str) {
    let n = dst.len() - 1;
    for (d, c) in dst.iter_mut().zip(s.encode_utf16().take(n).chain(std::iter::repeat(0))) {
        *d = c;
    }
    dst[n] = 0;
}

/// Bildirim balonları için gizli pencere ve geçici simge.
struct Balloon {
    hwnd: HWND,
    shown: bool,
    timer: usize,
}

impl Balloon {
    fn new() -> Self {
        let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
        // SAFETY: önceden tanımlı "STATIC" sınıfıyla, hiç gösterilmeyen bir pencere.
        let hwnd = unsafe {
            CreateWindowExW(0, class.as_ptr(), std::ptr::null(), 0, 0, 0, 0, 0, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null())
        };
        Self { hwnd, shown: false, timer: 0 }
    }

    fn show(&mut self, baslik: &str, govde: &str) {
        if self.hwnd.is_null() {
            tracing::warn!(baslik, "bildirim penceresi yok; balon gösterilemedi");
            return;
        }
        // SAFETY: NOTIFYICONDATAW düz bir C yapısıdır; sıfırla başlatılıp gereken alanlar doldurulur.
        let mut nid: NOTIFYICONDATAW = unsafe { std::mem::zeroed() };
        nid.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = self.hwnd;
        nid.uID = BALLOON_ID;
        nid.uFlags = NIF_ICON | NIF_INFO;
        // SAFETY: sistem simgesi; serbest bırakılmaz.
        nid.hIcon = unsafe { LoadIconW(std::ptr::null_mut(), IDI_INFORMATION) };
        nid.dwInfoFlags = NIIF_INFO;
        fill(&mut nid.szInfoTitle, baslik);
        fill(&mut nid.szInfo, if govde.is_empty() { " " } else { govde });
        // SAFETY: `nid` bu çağrı boyunca geçerli.
        let ok = unsafe { Shell_NotifyIconW(if self.shown { NIM_MODIFY } else { NIM_ADD }, &nid) } != 0;
        if !ok {
            tracing::warn!(baslik, "bildirim balonu gösterilemedi");
            return;
        }
        self.shown = true;
        // SAFETY: iş parçacığı zamanlayıcısı; WM_TIMER bu iş parçacığının döngüsüne gelir.
        unsafe {
            if self.timer != 0 {
                KillTimer(std::ptr::null_mut(), self.timer);
            }
            self.timer = SetTimer(std::ptr::null_mut(), 0, BALLOON_MS, None);
        }
    }

    fn hide(&mut self) {
        // SAFETY: yukarıdakiyle aynı simge kimliği.
        unsafe {
            if self.timer != 0 {
                KillTimer(std::ptr::null_mut(), self.timer);
                self.timer = 0;
            }
            if self.shown {
                let mut nid: NOTIFYICONDATAW = std::mem::zeroed();
                nid.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
                nid.hWnd = self.hwnd;
                nid.uID = BALLOON_ID;
                Shell_NotifyIconW(NIM_DELETE, &nid);
                self.shown = false;
            }
        }
    }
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

/// Masaüstü bildirimi (tepsi iş parçacığındaki balon).
pub async fn notify(tray: Option<&Tray>, baslik: &str, govde: &str) {
    match tray {
        Some(t) => t.post(Update::Notify(baslik.to_owned(), govde.to_owned())),
        None => tracing::warn!(baslik, "tepsi yok; bildirim gösterilemedi"),
    }
}

fn icon(active: bool) -> Option<Icon> {
    Icon::from_rgba(logo_rgba(32, active).to_vec(), 32, 32).ok()
}

fn command(id: &str) -> Option<TrayCommand> {
    Some(match id {
        "panel" => TrayCommand::Panel,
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
    let _ = menu.append(&MenuItem::with_id("panel", tr("Bugünüm…"), true, None));
    if can_start_day(status) {
        let _ = menu.append(&MenuItem::with_id("basla", tr("Güne başla"), true, None));
    }
    let meeting = tr(if meeting_open { "Toplantı bitti" } else { "Toplantıya giriyorum…" });
    let _ = menu.append_items(&[
        &MenuItem::with_id("toplanti", meeting, connected, None),
        &MenuItem::with_id("plan", tr("Sabah planı…"), connected, None),
        &MenuItem::with_id("rapor", tr("Akşam raporu / Günü kapat…"), connected, None),
        &MenuItem::with_id("saha", tr("Saha bildirimi…"), connected, None),
        &MenuItem::with_id("izin", tr("İzin talebi…"), connected, None),
        &PredefinedMenuItem::separator(),
        &MenuItem::with_id("hakkinda", tr("GTTS hakkında"), true, None),
    ]);
    menu
}

fn build(status: Option<&Status>, meeting_open: bool) -> anyhow::Result<TrayIcon> {
    // Sol tık "Bugünüm" panelini açar; menü sağ tıkla.
    let mut b = TrayIconBuilder::new()
        .with_tooltip(status_text(status))
        .with_menu(Box::new(menu(status, meeting_open)))
        .with_menu_on_left_click(false);
    if let Some(i) = icon(status.is_some_and(|s| s.toplaniyor)) {
        b = b.with_icon(i);
    }
    Ok(b.build()?)
}

/// Oturum başına tek tepsi: oturum açılışında Run kaydı ile ajan servisi (tray_launch) aynı anda
/// başlatabilir. Kilit (Local\ ad alanı, oturuma özgü) süreç boyunca tutulur. İkinci kopya `false` alır.
pub fn single_instance() -> bool {
    let name: Vec<u16> = "Local\\GttsTepsi".encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: ad sıfırla biten UTF-16 dizedir; tutamaç bilerek kapatılmaz (süreç bitince bırakılır).
    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
        !(handle.is_null() || GetLastError() == ERROR_ALREADY_EXISTS)
    }
}

pub async fn spawn(cmd: mpsc::UnboundedSender<TrayCommand>) -> Option<Tray> {
    let click = cmd.clone();
    TrayIconEvent::set_event_handler(Some(move |e: TrayIconEvent| {
        if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
            let _ = click.send(TrayCommand::Panel);
        }
    }));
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
            let mut balloon = Balloon::new();
            let _ = ready_tx.send(Some(unsafe { GetCurrentThreadId() }));
            // SAFETY: standart Win32 mesaj döngüsü; tepsi penceresinin iletileri buradan dağıtılır.
            while unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) } > 0 {
                if msg.message == WM_TIMER && msg.hwnd.is_null() && msg.wParam == balloon.timer {
                    balloon.hide();
                    continue;
                }
                if msg.message == WM_APP && msg.hwnd.is_null() {
                    for u in rx.try_iter() {
                        match u {
                            Update::Status(s) => status = s,
                            Update::Meeting(m) => meeting_open = m,
                            Update::Notify(baslik, govde) => balloon.show(&baslik, &govde),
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
