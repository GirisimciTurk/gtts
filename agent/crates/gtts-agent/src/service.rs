//! Windows servisi girişi: `gtts-agent service` (servis yöneticisi bu argümanla başlatır).
//! Oturum ve güç bildirimleri servis denetim işleyicisinden toplayıcıya, durdurma isteği ajanın
//! kapanış sinyaline aktarılır (AGENT_STOP yazılır). Kurulum: packaging/windows.

use std::{ffi::OsString, sync::Arc, time::Duration};

use windows_service::{
    define_windows_service,
    service::{ServiceControl, ServiceControlAccept, ServiceExitCode, ServiceState, ServiceStatus, ServiceType},
    service_control_handler::{self, ServiceControlHandlerResult},
    service_dispatcher,
};

use crate::platform::windows::{ServiceSignal, set_signal_source};

pub const SERVICE_NAME: &str = "GttsAgent";
/// Kayıt bekleyen servisin kimlik dosyalarına bakma aralığı.
const REGISTRATION_POLL: Duration = Duration::from_secs(10);

define_windows_service!(ffi_service_main, service_main);

pub fn run() -> anyhow::Result<()> {
    service_dispatcher::start(SERVICE_NAME, ffi_service_main)?;
    Ok(())
}

fn service_main(_args: Vec<OsString>) {
    if let Err(e) = run_service() {
        tracing::error!(error = format!("{e:#}"), "ajan servisi durdu");
    }
}

fn status(state: ServiceState, accept: ServiceControlAccept, exit: u32) -> ServiceStatus {
    ServiceStatus {
        service_type: ServiceType::OWN_PROCESS,
        current_state: state,
        controls_accepted: accept,
        exit_code: ServiceExitCode::Win32(exit),
        checkpoint: 0,
        wait_hint: Duration::from_secs(10),
        process_id: None,
    }
}

fn run_service() -> anyhow::Result<()> {
    let (sig_tx, sig_rx) = std::sync::mpsc::channel::<ServiceSignal>();
    set_signal_source(sig_rx);
    let stop = Arc::new(tokio::sync::Notify::new());
    crate::set_stop_signal(stop.clone());
    let stop_wait = stop.clone();

    let handler = move |control: ServiceControl| -> ServiceControlHandlerResult {
        match control {
            ServiceControl::Stop | ServiceControl::Shutdown | ServiceControl::Preshutdown => {
                stop.notify_one();
                ServiceControlHandlerResult::NoError
            }
            ServiceControl::SessionChange(p) => {
                let _ = sig_tx.send(ServiceSignal::Session(p.reason, p.notification.session_id));
                ServiceControlHandlerResult::NoError
            }
            ServiceControl::PowerEvent(p) => {
                let _ = sig_tx.send(ServiceSignal::Power(p));
                ServiceControlHandlerResult::NoError
            }
            ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
            _ => ServiceControlHandlerResult::NotImplemented,
        }
    };
    let handle = service_control_handler::register(SERVICE_NAME, handler)?;
    let accept = ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN | ServiceControlAccept::SESSION_CHANGE | ServiceControlAccept::POWER_EVENT;
    handle.set_service_status(status(ServiceState::Running, accept, 0))?;

    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
    let result = runtime.block_on(async {
        let config = crate::config::Config::from_env()?;
        // MSI servisi kurulumda başlatır; cihaz henüz kaydedilmemişse servis çalışır durumda bekler ve
        // `gtts-agent register` bitince kendiliğinden devam eder (yeniden başlatma döngüsüne girmez).
        let state = crate::identity::StateDir::new(&config.state_dir);
        let mut logged = false;
        while !(state.load_device().is_ok() && matches!(state.load_tokens(), Ok(Some(_)))) {
            if !logged {
                tracing::info!("cihaz kaydedilmemiş; `gtts-agent register --sahiplik ...` bekleniyor");
                logged = true;
            }
            tokio::select! {
                () = stop_wait.notified() => return Ok(()),
                () = tokio::time::sleep(REGISTRATION_POLL) => {}
            }
        }
        if logged {
            tracing::info!("cihaz kaydı bulundu; ajan başlıyor");
        }
        // Kurulum/yükseltme tepsiyi kapatır; açık oturumlarda yeniden başlatılır (platform/tray_launch.rs).
        crate::platform::tray_launch::ensure_tray_in_sessions();
        crate::run(config).await
    });
    handle.set_service_status(status(ServiceState::Stopped, ServiceControlAccept::empty(), u32::from(result.is_err())))?;
    result
}
