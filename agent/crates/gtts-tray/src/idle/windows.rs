//! Windows: GetLastInputInfo (oturumun son girdi anı) 15 sn'de bir yoklanır. Bir uygulama ekranın
//! açık kalmasını istiyorsa (video, sunum: ES_DISPLAY_REQUIRED) boşta sayılmaz.

use std::time::Duration;

use chrono::Local;
use tokio::sync::{mpsc, watch};
use windows_sys::Win32::{
    System::{
        Power::{CallNtPowerInformation, ES_DISPLAY_REQUIRED, SystemExecutionState},
        SystemInformation::GetTickCount,
    },
    UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO},
};

use super::{IdleChange, PollState};

const POLL: Duration = Duration::from_secs(15);
const POLL_WHILE_IDLE: Duration = Duration::from_secs(2);

fn idle_ms() -> Option<u64> {
    let mut info = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
    // SAFETY: cbSize doğru verilmiş yapı.
    if unsafe { GetLastInputInfo(&mut info) } == 0 {
        return None;
    }
    // İkisi de açılıştan beri ms (32 bit, ~49 günde başa döner).
    Some(u64::from(unsafe { GetTickCount() }.wrapping_sub(info.dwTime)))
}

fn display_required() -> bool {
    let mut state = 0u32;
    // SAFETY: çıkış tamponu 4 bayt (EXECUTION_STATE).
    let status = unsafe {
        CallNtPowerInformation(SystemExecutionState, std::ptr::null(), 0, (&mut state as *mut u32).cast(), std::mem::size_of::<u32>() as u32)
    };
    status == 0 && state & ES_DISPLAY_REQUIRED != 0
}

pub async fn run(threshold_sn: watch::Receiver<u32>, tx: mpsc::UnboundedSender<IdleChange>) {
    tracing::info!("boşta algılama: GetLastInputInfo");
    let mut state = PollState::default();
    loop {
        if let Some(ms) = idle_ms() {
            let threshold_ms = u64::from(*threshold_sn.borrow()) * 1000;
            if let Some(change) = state.update(ms, threshold_ms, display_required(), Local::now().fixed_offset())
                && tx.send(change).is_err()
            {
                return;
            }
        }
        tokio::time::sleep(if state.is_idle() { POLL_WHILE_IDLE } else { POLL }).await;
    }
}
