//! Windows toplayıcısı. Şartname v2 → Toplanan olaylar (Windows sütunu).
//!
//! | Olay           | Kaynak                                                                 |
//! |----------------|------------------------------------------------------------------------|
//! | LOGON / LOGOFF | SERVICE_CONTROL_SESSIONCHANGE: WTS_SESSION_LOGON / LOGOFF (yerel konsol) |
//! | LOCK / UNLOCK  | SERVICE_CONTROL_SESSIONCHANGE: WTS_SESSION_LOCK / UNLOCK              |
//! | SLEEP / WAKE   | SERVICE_CONTROL_POWEREVENT: PBT_APMSUSPEND / PBT_APMRESUME*            |
//!
//! Servis (session 0) bu iletileri servis denetim işleyicisinden alır (bkz. `service.rs`);
//! başlangıçta açık oturumlar WTS ile listelenir. Uzak masaüstü (RDP) oturumları ve SyncHUB'ın kapalı olduğu
//! hesapların oturumları (`crate::accounts`) sayılmaz; hesap sonradan açılırsa açık oturumu eklenir.
//! Olay eşlemesi Linux'la aynı izleyicidedir (`gtts_agent_core::presence`).

use std::sync::{
    Arc, Mutex, OnceLock,
    atomic::{AtomicBool, Ordering},
};

use gtts_agent_core::{
    event::AgentEvent,
    presence::{Signal, Tracker},
};

use crate::accounts::Accounts;
use tokio::sync::mpsc;
use windows_service::service::{DisplayState, PowerBroadcastSetting, PowerEventParam, SessionChangeReason};
use windows_sys::Win32::System::RemoteDesktop::{
    WTS_CURRENT_SERVER_HANDLE, WTS_SESSION_INFOW, WTSActive, WTSClientProtocolType, WTSEnumerateSessionsW, WTSFreeMemory,
    WTSINFOEXW, WTSQuerySessionInformationW, WTSSessionInfoEx,
};

/// Servis denetim işleyicisinin ilettiği bildirimler.
pub enum ServiceSignal {
    Session(SessionChangeReason, u32),
    Power(PowerEventParam),
}

static SIGNALS: OnceLock<Mutex<Option<std::sync::mpsc::Receiver<ServiceSignal>>>> = OnceLock::new();

/// Servis başlarken çağrılır: işleyicinin bildirimleri buradan okunur.
pub fn set_signal_source(rx: std::sync::mpsc::Receiver<ServiceSignal>) {
    let _ = SIGNALS.set(Mutex::new(Some(rx)));
}

/// Oturumun istemci protokolü: 0 yerel konsol, 2 RDP.
fn is_console(session_id: u32) -> bool {
    let mut buf = std::ptr::null_mut();
    let mut len = 0u32;
    // SAFETY: WTS tamponu sistem ayırır, okuduktan sonra WTSFreeMemory ile bırakılır.
    unsafe {
        if WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, session_id, WTSClientProtocolType, &mut buf, &mut len) == 0 || buf.is_null() {
            return false;
        }
        let protocol = *(buf as *const u16);
        WTSFreeMemory(buf.cast());
        protocol == 0
    }
}

/// Oturum kilitli mi (WTSSessionInfoEx; 0 = kilitli, 1 = açık).
fn is_locked(session_id: u32) -> bool {
    let mut buf = std::ptr::null_mut();
    let mut len = 0u32;
    // SAFETY: tampon WTSINFOEXW boyutunda döner; seviye 1 alanları okunur ve bırakılır.
    unsafe {
        if WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, session_id, WTSSessionInfoEx, &mut buf, &mut len) == 0 || buf.is_null() {
            return false;
        }
        let info = &*(buf as *const WTSINFOEXW);
        let locked = info.Level == 1 && info.Data.WTSInfoExLevel1.SessionFlags == 0;
        WTSFreeMemory(buf.cast());
        locked
    }
}

/// Yerel konsol oturumu ve SyncHUB bu oturumun hesabında açık mı. Hesap listesi henüz boşken (eski kayıt)
/// bütün yerel oturumlar sayılır; hesabı okunamayan oturum sayılmaz.
fn counted(session_id: u32, accounts: &Accounts) -> bool {
    is_console(session_id)
        && (accounts.is_unbound() || super::account_windows::session_account(session_id).is_some_and(|a| accounts.allows(&a)))
}

/// Açık olan yerel grafik oturumlar (başlangıçta ve bir hesap açılınca; izlenenler yeniden eklenmez).
fn initial_sessions(accounts: &Accounts) -> Vec<Signal> {
    let mut list: *mut WTS_SESSION_INFOW = std::ptr::null_mut();
    let mut count = 0u32;
    let mut out = Vec::new();
    // SAFETY: dizi `count` elemanlıdır ve WTSFreeMemory ile bırakılır.
    unsafe {
        if WTSEnumerateSessionsW(WTS_CURRENT_SERVER_HANDLE, 0, 1, &mut list, &mut count) == 0 {
            return out;
        }
        for s in std::slice::from_raw_parts(list, count as usize) {
            if s.SessionId == 0 {
                continue; // servis oturumu
            }
            out.push(Signal::SessionAppeared {
                id: s.SessionId.to_string(),
                graphical: counted(s.SessionId, accounts),
                active: s.State == WTSActive,
                locked: is_locked(s.SessionId),
                initial: true,
            });
        }
        WTSFreeMemory(list.cast());
    }
    out
}

fn translate(sig: ServiceSignal, accounts: &Accounts) -> Option<Signal> {
    Some(match sig {
        ServiceSignal::Session(reason, id) => {
            let id_s = id.to_string();
            match reason {
                SessionChangeReason::SessionLogon => {
                    Signal::SessionAppeared { id: id_s, graphical: counted(id, accounts), active: true, locked: false, initial: false }
                }
                SessionChangeReason::SessionLogoff => Signal::SessionGone { id: id_s },
                SessionChangeReason::SessionLock => Signal::LockedChanged { id: id_s, locked: true },
                SessionChangeReason::SessionUnlock => Signal::LockedChanged { id: id_s, locked: false },
                SessionChangeReason::ConsoleConnect => Signal::ActiveChanged { id: id_s, active: true },
                SessionChangeReason::ConsoleDisconnect => Signal::ActiveChanged { id: id_s, active: false },
                _ => return None,
            }
        }
        ServiceSignal::Power(p) => match p {
            PowerEventParam::Suspend => Signal::PrepareForSleep(true),
            PowerEventParam::ResumeSuspend | PowerEventParam::ResumeAutomatic => Signal::PrepareForSleep(false),
            // Modern bekleme (kapak kapalı): uyku bildirimi gelmez; ekran kapalıyken HEARTBEAT gönderilmesin.
            PowerEventParam::PowerSettingChange(PowerBroadcastSetting::ConsoleDisplayState(d)) => Signal::DisplayChanged(d != DisplayState::Off),
            _ => return None,
        },
    })
}

pub fn spawn(tx: mpsc::Sender<AgentEvent>, present: Arc<AtomicBool>, accounts: Arc<Accounts>) {
    let source = SIGNALS.get().and_then(|m| m.lock().ok()?.take());
    let Some(source) = source else {
        // Servis olarak çalışmıyor (geliştirme): oturum olayları alınamaz, kullanıcı başında sayılır.
        tracing::warn!("servis olarak çalışmıyor; oturum ve güç olayları alınamaz");
        present.store(true, Ordering::Relaxed);
        return;
    };

    // İşleyici eşzamanlı (servis iş parçacığı); bildirimler tokio kanalına aktarılır.
    let (sig_tx, mut sig_rx) = mpsc::unbounded_channel::<Signal>();
    let thread_accounts = accounts.clone();
    std::thread::Builder::new()
        .name("gtts-wts".into())
        .spawn(move || {
            for sig in source {
                if let Some(s) = translate(sig, &thread_accounts)
                    && sig_tx.send(s).is_err()
                {
                    return;
                }
            }
        })
        .expect("WTS iş parçacığı başlatılamadı");

    tokio::spawn(async move {
        let mut tracker = Tracker::new();
        for s in initial_sessions(&accounts) {
            tracker.apply(s);
        }
        present.store(tracker.present(), Ordering::Relaxed);
        tracing::info!("Windows oturum toplayıcısı başladı");
        let mut changed = accounts.subscribe();
        loop {
            let signals = tokio::select! {
                s = sig_rx.recv() => match s {
                    Some(s) => vec![s],
                    None => return,
                },
                // Bir hesap açıldı: o hesabın açık oturumu açılış (LOGON) yazılmadan izlenmeye başlar.
                r = changed.changed() => {
                    if r.is_err() {
                        return;
                    }
                    let acc = accounts.clone();
                    tokio::task::spawn_blocking(move || initial_sessions(&acc)).await.unwrap_or_default()
                }
            };
            for tip in signals.into_iter().flat_map(|s| tracker.apply(s)) {
                tracing::debug!(olay = tip.as_str(), "oturum olayı");
                if tx.send(AgentEvent::now(tip)).await.is_err() {
                    return;
                }
            }
            present.store(tracker.present(), Ordering::Relaxed);
        }
    });
}
