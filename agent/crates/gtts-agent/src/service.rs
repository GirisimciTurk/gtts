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
/// Kayıt bekleyen servisin kimlik dosyalarına bakma aralığı (komut satırından kayıt).
const REGISTRATION_POLL: Duration = Duration::from_secs(10);
/// Giriş başlatılamazsa (CRM'e ulaşılamıyor) yeniden deneme aralığı.
const REGISTRATION_RETRY: Duration = Duration::from_secs(60);
/// Sunucu kaydı reddettiyse (giriş yapan aktif çalışan değil) yeni kod için bekleme.
const REGISTRATION_REJECTED_WAIT: Duration = Duration::from_secs(5 * 60);
/// Bu kadar kod üst üste kullanılmadan dolarsa CRM `SLOW_POLL` aralığıyla yoklanır: kimsenin kaydetmediği
/// bilgisayar CRM'e beş saniyede bir istek göndermesin (kayıt yine en geç bu kadar gecikir).
const IDLE_CODES: u32 = 3;
const SLOW_POLL: Duration = Duration::from_secs(30);
/// Durdurma isteğinden sonra servis yöneticisine bildirilen bekleme süresi (son gönderim 5 sn ile sınırlı).
const STOP_WAIT_HINT: Duration = Duration::from_secs(15);
/// Servisin bekleyen giriş kodunu tepsiye bildirdiği anahtar: HKLM'de, kullanıcılar okur, yalnızca
/// yöneticiler ve servis yazar. Değerler: Adres (doğrulama sayfası, kod ekli), Kod; sunucu son girişi
/// reddettiyse Hata (çalışana gösterilir; kayıt tamamlanınca anahtarla birlikte silinir).
pub const KAYIT_ANAHTARI: &str = "SOFTWARE\\GTTS\\Kayit";
/// Yönetici cihazı uzaktan sildiğinde servis buraya silinme zamanını (`Zaman`) yazar. Varken servis
/// kendiliğinden kayda girmez ve tepsi açılmaz: silinen bilgisayar yeniden başlayınca giriş sayfası
/// açılmasın. Komut satırından kayıt (`gtts-agent register`) ya da kaldırıp yeniden kurma (MSI bütün
/// `SOFTWARE\GTTS` anahtarını siler) işareti kaldırır.
pub const SILINDI_ANAHTARI: &str = "SOFTWARE\\GTTS\\Silindi";

define_windows_service!(ffi_service_main, service_main);

/// Servis durum tutamacı: durdurma isteğinde denetim işleyicisi "duruyor" bildirir.
static HANDLE: std::sync::OnceLock<service_control_handler::ServiceStatusHandle> = std::sync::OnceLock::new();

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
                // Servis yöneticisi (ve güncelleme kurulumu) servisin durmakta olduğunu bilsin; son gönderim sürerken
                // "yanıt vermiyor" sayılıp kurulum geri alınmasın.
                if let Some(h) = HANDLE.get() {
                    let mut st = status(ServiceState::StopPending, ServiceControlAccept::empty(), 0);
                    st.checkpoint = 1;
                    st.wait_hint = STOP_WAIT_HINT;
                    let _ = h.set_service_status(st);
                }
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
    let _ = HANDLE.set(handle);
    register_display_notifications(&handle);
    let accept = ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN | ServiceControlAccept::SESSION_CHANGE | ServiceControlAccept::POWER_EVENT;
    handle.set_service_status(status(ServiceState::Running, accept, 0))?;

    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
    let result = runtime.block_on(async {
        let config = crate::config::Config::from_env()?;
        // MSI servisi kurulumda başlatır; cihaz henüz kaydedilmemişse servis girişi kendisi başlatır, kodu
        // tepsiye bildirir ve kayıt bitince devam eder (yeniden başlatma döngüsüne girmez).
        let state = crate::identity::StateDir::new(&config.state_dir);
        if !registered(&state) && crate::config::registry::read_hklm_string(SILINDI_ANAHTARI, "Zaman").is_some() {
            tracing::warn!(
                "bu bilgisayarın SyncHUB kaydı yönetici tarafından silindi; yeniden kayıt için yönetici olarak \
                 `gtts-agent register --sahiplik SIRKET` çalıştırın ya da SyncHUB'ı kaldırıp yeniden kurun"
            );
            return Ok(());
        }
        if !registered(&state) {
            // Kayıtsız: giriş kodu her oturumdaki tepside gösterilir.
            crate::platform::tray_launch::ensure_tray_in_sessions(None);
            if !register_until_done(&config, &state, &stop_wait).await {
                return Ok(());
            }
            tracing::info!("cihaz kaydı bulundu; ajan başlıyor");
        }
        // Servis kapalıyken komut satırından kayıt olunduysa eski kod kalmış olabilir.
        crate::config::registry::delete_hklm_key(KAYIT_ANAHTARI);
        // Kurulum/yükseltme tepsiyi kapatır; açık oturumlarda yeniden başlatılır (platform/tray_launch.rs).
        crate::platform::tray_launch::SERVICE.store(true, std::sync::atomic::Ordering::Relaxed);
        crate::platform::tray_launch::ensure_tray_in_sessions(Some(&crate::accounts::Accounts::load(&state)));
        // Ajan açılamazsa (yerel bir sorun) servis durmaz, artan aralıklarla yeniden dener: hata koduyla duran
        // servisi servis yöneticisi yeniden başlatmaz ve bilgisayar bir sonraki açılışa kadar kayıt yapmazdı.
        match crate::run_until_stopped(&config).await? {
            crate::RunEnd::Deleted => {
                // Servis temiz durur (çıkış kodu 0): kurtarma eylemi yeniden başlatmaz.
                if let Err(e) = crate::config::registry::write_hklm_string(SILINDI_ANAHTARI, "Zaman", &chrono::Utc::now().to_rfc3339()) {
                    tracing::warn!(error = %e, "silinme işareti yazılamadı");
                }
                Ok(())
            }
            // Kurtarma eylemi (MSI: 5 sn sonra yeniden başlat) yalnızca beklenmedik kapanışta çalışır; hata koduyla
            // durmak sayılmaz (FailureActionsOnNonCrashFailures kapalı). Süreç durum bildirmeden çıkar; yeniden
            // açılan servis kayıtsızdır, girişi başlatır; tepsi giriş sayfasını açar ve "Bu bilgisayarı kaydet" gösterir.
            crate::RunEnd::Departed => {
                tracing::warn!("çalışanın kaydı kapalı; servis yeniden kayıt için yeniden başlatılıyor");
                std::process::exit(3)
            }
            crate::RunEnd::Stopped => Ok(()),
        }
    });
    handle.set_service_status(status(ServiceState::Stopped, ServiceControlAccept::empty(), u32::from(result.is_err())))?;
    result
}

/// Konsol ekranının açılıp kapanma bildirimleri (modern bekleme kipinde uyku bildirimi gelmez). Kayıt
/// sırasında Windows ekranın o anki durumunu da bildirir.
fn register_display_notifications(handle: &service_control_handler::ServiceStatusHandle) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::{
        System::{Power::RegisterPowerSettingNotification, SystemServices::GUID_CONSOLE_DISPLAY_STATE},
        UI::WindowsAndMessaging::DEVICE_NOTIFY_SERVICE_HANDLE,
    };
    // SAFETY: tutamaç bu servisin durum tutamacıdır ve servis boyunca geçerlidir; GUID statiktir.
    let h = unsafe { RegisterPowerSettingNotification(handle.as_raw_handle(), &GUID_CONSOLE_DISPLAY_STATE, DEVICE_NOTIFY_SERVICE_HANDLE) };
    if h == 0 {
        tracing::warn!(error = %std::io::Error::last_os_error(), "ekran durumu bildirimlerine kaydolunamadı");
    }
}

fn registered(state: &crate::identity::StateDir) -> bool {
    state.load_device().is_ok() && matches!(state.load_tokens(), Ok(Some(_)))
}

/// Kayıt denemesinin neden tamamlanmadığı.
enum Failure {
    /// CRM'e ulaşılamadı ya da cihaz akışı başlatılamadı.
    Crm(anyhow::Error),
    /// Kod kullanılmadan süresi doldu ya da çalışan girişi reddetti.
    Unused(anyhow::Error),
    /// Giriş yapıldı ama Zaman Servisi kaydı reddetti (ya da ulaşılamadı).
    Server(anyhow::Error),
}

/// Cihaz kaydını servis içinden yapar: CRM'de cihaz akışını başlatır, adresi ve kodu tepsinin okuyacağı
/// anahtara yazar (tepsi tarayıcıyı açar), giriş yapılınca cihazı kaydeder. Kodun süresi dolarsa yenisi
/// alınır; birkaç kod üst üste kullanılmazsa CRM daha seyrek yoklanır. Sunucu kaydı reddederse nedeni
/// tepsiye bildirilir (`Hata`). Kayıt komut satırından da yapılabilir (`gtts-agent register`); o zaman
/// bekleyen akış bırakılır. Sahiplik kurulumun `Sahiplik` ayarından (yoksa şirket cihazı). Durdurma
/// istenirse `false`.
async fn register_until_done(
    config: &crate::config::Config,
    state: &crate::identity::StateDir,
    stop: &tokio::sync::Notify,
) -> bool {
    use crate::config::registry;
    use gtts_agent_core::register::Ownership;

    tracing::info!("cihaz kaydedilmemiş; tepsideki giriş ya da `gtts-agent register --sahiplik ...` bekleniyor");
    let mut unused = 0;
    while !registered(state) {
        let sahiplik = registry::read_hklm_string("SOFTWARE\\GTTS", "Sahiplik")
            .and_then(|s| s.trim().parse::<Ownership>().ok())
            .unwrap_or(Ownership::Sirket);
        let poll_min = if unused >= IDLE_CODES { SLOW_POLL } else { Duration::ZERO };
        let attempt = async {
            let oidc = crate::oauth::Oidc::discover(crate::http::crm_client(config).map_err(Failure::Crm)?, &config.crm_issuer)
                .await
                .map_err(Failure::Crm)?;
            let auth = oidc.start_device_flow().await.map_err(Failure::Crm)?;
            let adres = auth.verification_uri_complete.as_deref().unwrap_or(&auth.verification_uri);
            for (ad, deger) in [("Adres", adres), ("Kod", auth.user_code.as_str())] {
                if let Err(e) = registry::write_hklm_string(KAYIT_ANAHTARI, ad, deger) {
                    tracing::warn!(error = %e, "giriş kodu tepsiye bildirilemedi");
                }
            }
            tracing::info!(kod = %auth.user_code, "giriş kodu tepsiye bildirildi");
            let resp = oidc.poll_every(&auth, poll_min).await.map_err(Failure::Unused)?;
            let tokens = crate::oauth::to_tokens(resp, None).map_err(Failure::Server)?;
            crate::register::complete(config, state, sahiplik, tokens).await.map_err(Failure::Server)
        };
        let console = async {
            loop {
                tokio::time::sleep(REGISTRATION_POLL).await;
                if registered(state) {
                    return;
                }
            }
        };
        let result = tokio::select! {
            () = stop.notified() => {
                registry::delete_hklm_key(KAYIT_ANAHTARI);
                return false;
            }
            () = console => None,
            r = attempt => Some(r),
        };
        let wait = match result {
            Some(Ok(info)) => {
                registry::delete_hklm_key(KAYIT_ANAHTARI);
                tracing::info!(cihaz = %info.device_id, sahiplik = %info.sahiplik, "cihaz kaydedildi");
                continue;
            }
            None => {
                registry::delete_hklm_key(KAYIT_ANAHTARI);
                continue;
            }
            Some(Err(Failure::Crm(e))) => {
                tracing::warn!(error = format!("{e:#}"), "kayıt için CRM'e ulaşılamadı; bir dakika sonra yeniden denenecek");
                // Eski kod tepside kalmasın (süresi dolmuş olabilir); son kayıt hatası kalır.
                for ad in ["Adres", "Kod"] {
                    registry::delete_hklm_value(KAYIT_ANAHTARI, ad);
                }
                REGISTRATION_RETRY
            }
            Some(Err(Failure::Unused(e))) => {
                unused += 1;
                tracing::info!(error = format!("{e:#}"), "giriş kodu kullanılmadı; yenisi alınıyor");
                Duration::ZERO
            }
            Some(Err(Failure::Server(e))) => {
                unused = 0;
                tracing::warn!(error = format!("{e:#}"), "giriş yapıldı ama cihaz kaydedilemedi");
                // Kod kullanıldı: silinir; neden tepside görünür ve yeni kod gelene kadar kalır.
                registry::delete_hklm_key(KAYIT_ANAHTARI);
                let neden = match e.downcast_ref::<crate::register::Rejected>() {
                    Some(r) => format!("Bilgisayar kaydı tamamlanamadı: {}", r.0),
                    None => "Bilgisayar kaydı tamamlanamadı: SyncHUB sunucusuna ulaşılamadı; birazdan yeniden dene.".to_owned(),
                };
                if let Err(e) = registry::write_hklm_string(KAYIT_ANAHTARI, "Hata", &neden) {
                    tracing::warn!(error = %e, "kayıt hatası tepsiye bildirilemedi");
                }
                REGISTRATION_REJECTED_WAIT
            }
        };
        if !wait.is_zero() {
            tokio::select! {
                () = stop.notified() => return false,
                () = tokio::time::sleep(wait) => {}
            }
        }
    }
    true
}
