//! SyncHUB ajanı — sistem süreci.
//!
//! Olayları platform toplayıcılarından alır, yerel kuyruğa yazar ve Zaman Servisine
//! toplu olarak gönderir. Tepsi simgesi ve pencereler ayrı bir kullanıcı sürecinde
//! (Tauri) çalışacaktır; bu süreç onlarla yerel bir kanaldan konuşacaktır.

mod accounts;
mod config;
mod gate;
mod http;
mod identity;
mod ipc_server;
mod keystore;
mod oauth;
mod platform;
mod recent;
mod register;
mod relogin;
mod sender;
mod update;
#[cfg(windows)]
mod service;

use std::sync::{Arc, Mutex};

use anyhow::{Context, bail};
use gtts_agent_core::{
    HEARTBEAT_INTERVAL, QUEUE_RETENTION_DAYS, errors,
    event::{AgentEvent, EventType},
    ipc::{CloseReason, Message},
    queue::Queue,
    register::Ownership,
};
use tokio::sync::mpsc;

const SETTINGS_REFRESH: std::time::Duration = std::time::Duration::from_secs(60 * 60);
/// Devre dışı cihaz bu aralıkla yeniden etkinleştirilmiş mi diye bakar.
const DISABLED_PROBE: std::time::Duration = std::time::Duration::from_secs(5 * 60);
/// Kapat talebinin bağlı tepsilere ulaşması için silmeden önce beklenen süre.
const CLOSE_DELIVERY: std::time::Duration = std::time::Duration::from_secs(2);
/// Durdurulurken son gönderime ayrılan süre (servis yöneticisi ve kurulum durmayı bekler).
const FINAL_FLUSH: std::time::Duration = std::time::Duration::from_secs(5);
/// Yeni sürüm duyurusuna bu aralıkla bakılır (günde 3 kez; ilk bakış açılışta). Ayarlar saatte bir
/// yenilenmeye devam eder: duyuru aynı yanıtta gelir, aradaki duyurular yok sayılır.
#[cfg(windows)]
const UPDATE_CHECK: std::time::Duration = std::time::Duration::from_secs(8 * 60 * 60);
/// Yeni sürüm çalışan bilgisayar başındayken en fazla bu kadar ertelenir.
#[cfg(windows)]
const UPDATE_MAX_DEFER: std::time::Duration = std::time::Duration::from_secs(2 * 24 * 60 * 60);

/// Ajanın neden durduğu.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunEnd {
    /// Servis durduruldu (SIGTERM, servis yöneticisi).
    Stopped,
    /// Yönetici cihazı uzaktan sildi; bu bilgisayardaki SyncHUB kimliği silindi.
    Deleted,
    /// Cihazın çalışanı ayrıldı; SyncHUB kimliği silindi, bilgisayar yeniden kayda açılır.
    Departed,
}

const USAGE: &str = "Kullanım:
  gtts-agent                          ajanı çalıştırır (önce kayıt gerekir)
  gtts-agent register --sahiplik S    EKYP hesabıyla giriş yapar, cihazı kaydeder (S: SIRKET | KISISEL)
  gtts-agent install-update DOSYA.msi (Windows) MSI'ın imzasını denetler ve sessiz kurulumu başlatır

Ortam değişkenleri: GTTS_SERVER_URL, GTTS_CRM_ISSUER, GTTS_STATE_DIR, GTTS_SERVER_CA_FILE (geliştirme),
GTTS_SOCKET (tepsi kanalı; varsayılan /run/gtts-agent/agent.sock), GTTS_FLUSH_SECS, RUST_LOG";

fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();

    // Windows servis yöneticisi `gtts-agent service` ile başlatır; günlük dosyaya yazılır.
    #[cfg(windows)]
    if args.first().map(String::as_str) == Some("service") {
        let log = config::Config::from_env().ok().map(|c| c.state_dir.join("agent.log"));
        init_logging(log.as_deref());
        return service::run();
    }

    init_logging(None);
    tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?.block_on(cli(args))
}

/// Hata kaydı (panelde Sistem → Hatalar): ajanın uyarı ve hataları, tepsi ile pencerelerden gelenler;
/// dakikada bir gönderilir (`send_errors`).
pub static ERRORS: errors::ErrorBuffer = errors::ErrorBuffer::new("AJAN");
/// Hata gönderiminin kendi günlük hedefi: hata kaydına alınmaz (döngü olmasın).
const ERRORS_TARGET: &str = "gtts_agent::hata_gonderimi";
const ERRORS_INTERVAL: std::time::Duration = std::time::Duration::from_secs(60);

fn init_logging(file: Option<&std::path::Path>) {
    use tracing_subscriber::prelude::*;
    let filter = tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into());
    // Son uyarılar "Sorun bildir"in tanılama bilgisi için bellekte de tutulur; uyarı ve hatalar hata kaydına gider.
    let registry = tracing_subscriber::registry()
        .with(filter)
        .with(recent::RecentWarnings)
        .with(errors::CaptureLayer::new(&ERRORS, &[ERRORS_TARGET]));
    match file.and_then(|p| RotatingFile::open(p, LOG_LIMIT).ok()) {
        Some(f) => registry.with(tracing_subscriber::fmt::layer().with_ansi(false).with_writer(Mutex::new(f))).init(),
        None => registry.with(tracing_subscriber::fmt::layer()).init(),
    }
}

/// Günlük dosyasının en fazla boyutu; aşılınca `.1` adıyla bir önceki saklanır (toplam en fazla iki kat).
const LOG_LIMIT: u64 = 5 * 1024 * 1024;

/// Boyutu sınırlı günlük dosyası: uzun süre çevrimdışı kalan bilgisayarda diski doldurmaz.
struct RotatingFile {
    path: std::path::PathBuf,
    file: std::fs::File,
    size: u64,
    limit: u64,
}

impl RotatingFile {
    fn open(path: &std::path::Path, limit: u64) -> std::io::Result<Self> {
        let file = std::fs::OpenOptions::new().create(true).append(true).open(path)?;
        let size = file.metadata()?.len();
        let mut f = Self { path: path.to_owned(), file, size, limit };
        if f.size >= limit {
            f.rotate()?;
        }
        Ok(f)
    }

    fn rotate(&mut self) -> std::io::Result<()> {
        let old = self.path.with_extension("log.1");
        std::fs::rename(&self.path, &old)?;
        self.file = std::fs::OpenOptions::new().create(true).append(true).open(&self.path)?;
        self.size = 0;
        Ok(())
    }
}

impl std::io::Write for RotatingFile {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.size + buf.len() as u64 > self.limit && self.size > 0 {
            // Döndürülemezse (dosya başka süreçte açık) aynı dosyaya yazmaya devam edilir.
            let _ = self.rotate();
        }
        let n = self.file.write(buf)?;
        self.size += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}

/// Servis durdurma isteği (Windows servis denetim işleyicisi bildirir).
static STOP: std::sync::OnceLock<Arc<tokio::sync::Notify>> = std::sync::OnceLock::new();

#[cfg_attr(not(windows), allow(dead_code))]
pub fn set_stop_signal(notify: Arc<tokio::sync::Notify>) {
    let _ = STOP.set(notify);
}

async fn cli(args: Vec<String>) -> anyhow::Result<()> {
    let config = config::Config::from_env().context("yapılandırma okunamadı")?;

    match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        [] => match wait_for_registration(&config).await? {
            Registration::Ready => run_until_stopped(&config).await.map(|_| ()),
            // Temiz çıkış: birimin Restart=always'i 5 sn sonra yeni kimlik bilgileriyle başlatır.
            Registration::RestartForCredentials => Ok(()),
        },
        ["register", "--sahiplik", s] => register::run(&config, s.parse::<Ownership>().map_err(anyhow::Error::msg)?).await,
        // Otomatik güncellemenin kurulum adımı, elle (ve CI'daki MSI denemesinde): imza denetimi ve
        // ajandan bağımsız msiexec. Kurulum arka planda sürer; günlüğü durum klasöründedir.
        #[cfg(windows)]
        ["install-update", msi] => {
            let dir = config.state_dir.join("guncelleme");
            std::fs::create_dir_all(&dir).with_context(|| format!("{} oluşturulamadı", dir.display()))?;
            let log = dir.join("msiexec-elle.log");
            update::install(std::path::Path::new(msi), &log)?;
            println!("kurulum başladı; günlük: {}", log.display());
            Ok(())
        }
        ["-h" | "--help"] => {
            println!("{USAGE}");
            Ok(())
        }
        _ => bail!("{USAGE}"),
    }
}

enum Registration {
    /// Kayıtlı; ajan bu süreçte başlayabilir.
    Ready,
    /// Kayıt bu süreç beklerken yapıldı ve systemd'nin açtığı kimlik bilgileri süreç başlarken alındı:
    /// cihaz anahtarı eski (ör. panelden silinen kaydın anahtarı) ya da hiç yok. Süreç başlarsa sertifika
    /// ile anahtar uyuşmaz ve her denemede aynı hatayı verir; yeniden başlamalı.
    RestartForCredentials,
}

/// Kayıtsız bilgisayarda (Linux'ta kayıt komut satırından: `sudo gtts-agent register`) kayıt yapılana kadar
/// bekler; servis sürekli yeniden başlayıp günlüğü doldurmaz. Durdurulursa hata döner.
async fn wait_for_registration(config: &config::Config) -> anyhow::Result<Registration> {
    let state = identity::StateDir::new(&config.state_dir);
    if state.is_registered() {
        return Ok(Registration::Ready);
    }
    tracing::warn!("bu bilgisayar kayıtlı değil; `sudo gtts-agent register --sahiplik SIRKET|KISISEL` bekleniyor");
    let wait = async {
        while !(state.is_registered() && matches!(state.load_tokens(), Ok(Some(_)))) {
            tokio::time::sleep(std::time::Duration::from_secs(10)).await;
        }
    };
    tokio::select! {
        () = wait => {
            // `register` yeni anahtarı /etc/credstore.encrypted'a yazar; systemd onu yalnızca servis
            // başlarken $CREDENTIALS_DIRECTORY'ye açar.
            if std::env::var_os("CREDENTIALS_DIRECTORY").is_some() {
                tracing::info!("cihaz kaydı bulundu; yeni anahtarın açılması için servis yeniden başlıyor");
                Ok(Registration::RestartForCredentials)
            } else {
                tracing::info!("cihaz kaydı bulundu; ajan başlıyor");
                Ok(Registration::Ready)
            }
        }
        () = shutdown_signal() => bail!("kayıt beklenirken durduruldu"),
    }
}

/// Biriken hataları sunucuya gönderir; gönderilemezse (çevrimdışı, sunucu hatası) bir sonraki tura kalır.
async fn send_errors(sender: &sender::Sender, isletim_sistemi: &str) {
    loop {
        let list = ERRORS.take();
        if list.is_empty() {
            return;
        }
        let body = errors::request_body(&list, update::VERSION, isletim_sistemi);
        match sender.api("POST", "/agent/errors", Some(body)).await {
            Ok((200, _)) => {}
            // Sunucu gövdeyi reddetti: yeniden göndermenin anlamı yok.
            Ok((400, govde)) => {
                tracing::debug!(target: ERRORS_TARGET, %govde, "hata kaydı reddedildi");
            }
            Ok((durum, _)) => {
                tracing::debug!(target: ERRORS_TARGET, durum, "hata kaydı gönderilemedi");
                ERRORS.restore(list);
                return;
            }
            Err(e) => {
                tracing::debug!(target: ERRORS_TARGET, error = %e, "hata kaydı gönderilemedi");
                ERRORS.restore(list);
                return;
            }
        }
    }
}

pub async fn run(config: config::Config) -> anyhow::Result<RunEnd> {
    let state = Arc::new(identity::StateDir::new(&config.state_dir));
    // Çökme kaydı durum klasörüne yazılır; bir önceki çalışmanınki varsa gönderilecekler arasına alınır.
    let crash_file = state.root().join("cokme.json");
    for e in errors::take_crashes(&crash_file) {
        ERRORS.add(e);
    }
    errors::install_panic_hook("AJAN", crash_file);

    // Önce yalnızca yerel adımlar (kimlik, sertifika, kuyruk): ağ gerekmez. Biri başarısız olursa hiçbir
    // görev başlamadan hata döner; çağıran bir süre sonra yeniden dener (`run_until_stopped`).
    let device = state.load_device()?;
    let tokens = state.load_tokens()?.context("tokens.json yok; `gtts-agent register` ile yeniden giriş yapın")?;
    let ownership: Ownership = device.sahiplik.parse().map_err(anyhow::Error::msg)?;
    let device_http = device_client(&config, &state)?;
    let queue_path = config.queue_path();
    let queue_key = keystore::queue_key(state.root())?;
    let queue = Arc::new(Mutex::new(
        Queue::open(&queue_path, &queue_key).with_context(|| format!("kuyruk açılamadı: {}", queue_path.display()))?,
    ));

    // CRM'in adresleri ilk gerektiğinde öğrenilir: açılışta CRM'e ulaşılamasa da (otel ağı, VPN kapalı)
    // kayıt başlar, olaylar kuyrukta bekler.
    let oidc = oauth::Oidc::new(http::crm_client(&config)?, &config.crm_issuer);
    let token_manager = Arc::new(oauth::TokenManager::new(oidc, state.clone(), tokens));
    let gate = Arc::new(gate::Gate::new(ownership, state.clone()));
    let (notify, _) = tokio::sync::broadcast::channel::<gtts_agent_core::ipc::Message>(64);
    let sender = Arc::new(sender::Sender::new(
        device_http,
        &config.server_url,
        device.device_id,
        token_manager.clone(),
        gate.clone(),
        notify.clone(),
    ));
    tracing::info!(sunucu = %config.server_url, cihaz = %device.device_id, sahiplik = %device.sahiplik, surum = update::VERSION, "ajan başladı");

    // Toplayıcılar ve tepsi kanalı ağdan önce: çevrimdışı açılışta da olaylar kuyruğa yazılır, tepsi bağlanır.
    let (tx, mut rx) = mpsc::channel::<AgentEvent>(256);
    // SyncHUB'ın açık olduğu işletim sistemi hesapları: yalnızca onların oturum olayları toplanır.
    let accounts = Arc::new(accounts::Accounts::load(&state));
    let present = platform::spawn_collectors(tx.clone(), accounts.clone());
    // Tepsilerin bildirdiği boşta durumu: boştayken HEARTBEAT gönderilmez.
    let idle = Arc::new(ipc_server::Idle::default());
    let relogin = Arc::new(relogin::Relogin::default());
    let pending_update = Arc::new(update::Pending::default());

    let ipc = {
        let ipc = Arc::new(ipc_server::IpcState {
            sender: sender.clone(),
            gate: gate.clone(),
            events: tx.clone(),
            idle: idle.clone(),
            notify: notify.clone(),
            device_id: device.device_id,
            queue: queue.clone(),
            relogin: relogin.clone(),
            session_ended: token_manager.session_ended(),
            accounts: accounts.clone(),
            tokens: token_manager.clone(),
            update: pending_update.clone(),
        });
        let endpoint = config.socket_path.as_ref().map_or_else(ipc_server::default_endpoint, |p| p.to_string_lossy().into_owned());
        if let Err(e) = ipc_server::spawn(&endpoint, ipc.clone()) {
            tracing::warn!(error = format!("{e:#}"), "tepsi kanalı açılamadı; boşta algılama ve tepsi menüsü çalışmayacak");
        }
        // Durum değişikliklerini (toplama ve mesai penceresi, sunucu bağlantısı) bağlı tepsilere bildir.
        // Windows'ta mesai penceresinde kapatılmış (ya da mesai dışında Çıkış'la kapanmış) tepsi açık
        // oturumlarda yeniden başlatılır; Linux'ta bunu systemd kullanıcı birimi ve tepsinin kurduğu
        // dönüş zamanlayıcısı yapar.
        let watcher = ipc.clone();
        #[cfg(windows)]
        let launch_accounts = accounts.clone();
        tokio::spawn(async move {
            let mut last = None;
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(30));
            loop {
                tick.tick().await;
                let status = watcher.status();
                #[cfg(windows)]
                if status.mesaide && platform::tray_launch::SERVICE.load(std::sync::atomic::Ordering::Relaxed) {
                    let acc = launch_accounts.clone();
                    let _ = tokio::task::spawn_blocking(move || platform::tray_launch::ensure_tray_in_sessions(Some(&acc))).await;
                }
                if last.as_ref() != Some(&status) {
                    let _ = watcher.notify.send(Message::Durum(status.clone()));
                    last = Some(status);
                }
            }
        });
        ipc
    };

    // Toplayıcılardan gelen her olay önce kuyruğa yazılır. Kişisel cihazda toplama penceresi
    // dışındaki olaylar hiç yazılmaz.
    {
        let (q, q_gate) = (queue.clone(), gate.clone());
        tokio::spawn(async move {
            while let Some(ev) = rx.recv().await {
                if !q_gate.is_open() {
                    tracing::debug!(olay = ev.tip.as_str(), "toplama penceresi dışında; kaydedilmedi");
                    continue;
                }
                if let Err(e) = q.lock().expect("kuyruk kilidi").push(&ev) {
                    tracing::error!(error = %e, "olay kuyruğa yazılamadı");
                }
            }
        });
    }

    // HEARTBEAT: kullanıcı başındayken 5 dakikada bir. Ekran kilitliyken, uykudayken ya da boştayken
    // (tepsi bildirir) gönderilmez; aksi halde sunucu o süreyi aktif sayardı. Durum 30 sn'de bir
    // yoklanır, böylece ajan yeniden başladığında ilk HEARTBEAT 5 dakika beklemez.
    {
        let (hb_tx, hb_gate, hb_idle, hb_present) = (tx.clone(), gate.clone(), idle.clone(), present.clone());
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(30));
            let mut last: Option<tokio::time::Instant> = None;
            loop {
                tick.tick().await;
                if !hb_present.load(std::sync::atomic::Ordering::Relaxed) || hb_idle.is_idle() || !hb_gate.is_open() {
                    last = None; // dönüşte (UNLOCK/WAKE) sayaç sıfırdan başlar
                    continue;
                }
                if last.is_some_and(|t| t.elapsed() < HEARTBEAT_INTERVAL) {
                    continue;
                }
                if hb_tx.send(AgentEvent::now(EventType::Heartbeat)).await.is_err() {
                    break;
                }
                last = Some(tokio::time::Instant::now());
            }
        });
    }

    // Çalışan bilgisayarın başında mı: ekran açık ve kilitsiz, tepsiler boşta bildirmemiş.
    let at_desk = {
        let (present, idle) = (present.clone(), idle.clone());
        move || present.load(std::sync::atomic::Ordering::Relaxed) && !idle.is_idle()
    };

    // CRM oturumu bitince yeniden giriş: kod tepsiye bildirilir, çalışan tarayıcıda giriş yapar.
    {
        let (tokens, sender, relogin, ipc) = (token_manager.clone(), sender.clone(), relogin.clone(), ipc.clone());
        let at_desk = at_desk.clone();
        tokio::spawn(async move {
            relogin::run(tokens, sender, relogin, at_desk, move || {
                let _ = ipc.notify.send(Message::Durum(ipc.status()));
            })
            .await;
        });
    }

    // Sertifika yenileme: bitişe 30 günden az kaldıysa açılışta ve günde bir (çevrimdışıysa saatte bir denenir).
    {
        let (sender, state, config) = (sender.clone(), state.clone(), config.clone());
        tokio::spawn(async move {
            loop {
                let wait = match renew_if_due(&sender, &state, &config).await {
                    Ok(()) => std::time::Duration::from_secs(24 * 60 * 60),
                    Err(e) => {
                        tracing::warn!(error = %e, "cihaz sertifikası yenilenemedi; bir saat sonra yeniden denenecek");
                        std::time::Duration::from_secs(60 * 60)
                    }
                };
                tokio::time::sleep(wait).await;
            }
        });
    }

    // Hata kaydı: dakikada bir.
    {
        let sender = sender.clone();
        tokio::spawn(async move {
            let isletim_sistemi = recent::os_description();
            let mut tick = tokio::time::interval(ERRORS_INTERVAL);
            loop {
                tick.tick().await;
                send_errors(&sender, &isletim_sistemi).await;
            }
        });
    }

    // Ayarlar (boşta eşiği, kişisel cihaz toplama pencereleri): açılışta ve saatte bir; çevrimdışıyken ve cihaz
    // uzaktan devre dışı bırakıldıysa 5 dakikada bir (bağlantı gelince ya da yeniden etkinleştirilince hemen).
    // Yeni sürüm duyurusuna açılışta ve sonra 8 saatte bir bakılır (UPDATE_CHECK).
    // Windows'ta duyurulan yeni ajan sürümü çalışan bilgisayarın başında değilken kurulur (kurulum açık
    // pencereleri kapatır): ekran kilitli ya da boşta; en geç iki gün sonra; kişi "Şimdi güncelle" derse hemen. Mesai dışı tek başına yetmez:
    // akşam raporu mesai bitince yazılır, hafta sonu çalışan da olur.
    {
        let settings_sender = sender.clone();
        #[cfg(windows)]
        let update_state = pending_update.clone();
        #[cfg(windows)]
        let (update_server, update_root, at_desk) = (config.server_url.clone(), state.root().to_path_buf(), at_desk.clone());
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(DISABLED_PROBE);
            let mut last: Option<tokio::time::Instant> = None;
            #[cfg(windows)]
            let mut pending: Option<(update::UpdateOffer, tokio::time::Instant)> = None;
            #[cfg(windows)]
            let mut last_update_check: Option<tokio::time::Instant> = None;
            loop {
                // "Şimdi güncelle" bekleyen sürümü hemen kurdurur (yalnızca Windows'ta sürüm bekler).
                #[cfg(windows)]
                let now_requested = tokio::select! {
                    _ = tick.tick() => false,
                    () = update_state.requested() => true,
                };
                #[cfg(not(windows))]
                tick.tick().await;
                let disabled = matches!(settings_sender.remote_now(), sender::Remote::Disabled(_));
                let due = disabled || !settings_sender.is_connected() || last.is_none_or(|t| t.elapsed() >= SETTINGS_REFRESH);
                if due {
                    last = Some(tokio::time::Instant::now());
                    match settings_sender.refresh_settings().await {
                        #[cfg(windows)]
                        Ok(offer) if last_update_check.is_none_or(|t| t.elapsed() >= UPDATE_CHECK) => {
                            last_update_check = Some(tokio::time::Instant::now());
                            if let Some(offer) = offer
                                && pending.as_ref().is_none_or(|(o, _)| *o != offer)
                            {
                                update_state.set(Some(offer.surum.clone()));
                                pending = Some((offer, tokio::time::Instant::now()));
                            }
                        }
                        Ok(_) => {}
                        Err(sender::SendError::Disabled(_) | sender::SendError::Deleted(_) | sender::SendError::Departed(_)) => {}
                        Err(e) => tracing::debug!(error = %e, "ajan ayarları alınamadı; son bilinen ayarlar geçerli"),
                    }
                }
                #[cfg(windows)]
                if let Some((offer, since)) = &pending
                    && (now_requested || !at_desk() || since.elapsed() >= UPDATE_MAX_DEFER)
                {
                    if let Err(e) = update::apply(&settings_sender.http_client(), &update_server, &update_root, offer).await {
                        tracing::warn!(error = format!("{e:#}"), surum = %offer.surum, "ajan güncellenemedi; sonra yeniden denenecek");
                    }
                    pending = None;
                    update_state.set(None);
                }
            }
        });
    }

    let mut flush = tokio::time::interval(config.flush_interval);
    let mut purge = tokio::time::interval(std::time::Duration::from_secs(6 * 60 * 60));
    let mut remote = sender.remote();
    // Durdurma sinyali bir kez kurulur: gönderim sürerken gelen SIGTERM kaybolmasın.
    let shutdown = shutdown_signal();
    tokio::pin!(shutdown);
    let mut failures = RepeatLog::default();

    loop {
        tokio::select! {
            _ = flush.tick() => {
                match sender.flush(&queue).await {
                    Ok(()) => failures.reset(),
                    Err(sender::SendError::Disabled(_) | sender::SendError::Deleted(_) | sender::SendError::Departed(_)) => {}
                    // Yeniden giriş bekleniyor: tepside gösterilir, her turda yazılmaz.
                    Err(sender::SendError::Token(oauth::TokenError::SessionEnded)) => {}
                    Err(e @ sender::SendError::Rejected(..)) => {
                        if failures.should_log(&e.to_string()) {
                            tracing::error!(error = %e, "gönderim reddedildi; olaylar kuyrukta bekliyor");
                        }
                    }
                    Err(e) => {
                        if failures.should_log(&e.to_string()) {
                            tracing::warn!(error = %e, "gönderim başarısız; olaylar kuyrukta bekliyor");
                        }
                    }
                }
            }
            Ok(()) = remote.changed() => {
                let now = remote.borrow_and_update().clone();
                match now {
                    sender::Remote::Disabled(mesaj) => {
                        tracing::warn!(mesaj, "cihaz yönetici tarafından devre dışı bırakıldı; kayıt durdu, masaüstü uygulamaları kapatılıyor");
                        gate.set_disabled(true);
                        let _ = notify.send(Message::Kapat { neden: CloseReason::DevreDisi, mesaj });
                        let _ = notify.send(Message::Durum(ipc.status()));
                    }
                    sender::Remote::Normal => {
                        tracing::info!("cihaz yeniden etkinleştirildi; kayıt sürüyor");
                        gate.set_disabled(false);
                        let _ = notify.send(Message::Durum(ipc.status()));
                        // Kapatılan tepsi açık oturumlarda yeniden başlatılır (Linux'ta bir sonraki oturum açılışında).
                        #[cfg(windows)]
                        platform::tray_launch::ensure_tray_in_sessions(Some(&accounts));
                    }
                    sender::Remote::Deleted(mesaj) => {
                        tracing::warn!(mesaj, "cihaz yönetici tarafından silindi; masaüstü uygulamaları kapatılıyor ve SyncHUB kimliği siliniyor");
                        gate.set_disabled(true);
                        let _ = notify.send(Message::Kapat { neden: CloseReason::Silindi, mesaj });
                        tokio::time::sleep(CLOSE_DELIVERY).await;
                        match queue.lock().expect("kuyruk kilidi").clear() {
                            Ok(n) => tracing::info!(silinen = n, "gönderilmemiş olaylar silindi"),
                            Err(e) => tracing::error!(error = %e, "kuyruk boşaltılamadı"),
                        }
                        let kalan = state.wipe();
                        if kalan.is_empty() {
                            tracing::warn!("bu bilgisayardaki SyncHUB kimliği ve gönderilmemiş kayıtlar silindi; ajan duruyor");
                        } else {
                            tracing::error!(?kalan, "bazı dosyalar silinemedi; cihaz yine de kayıtsız sayılır");
                        }
                        return Ok(RunEnd::Deleted);
                    }
                    sender::Remote::Departed(mesaj) => {
                        // İşten ayrılanın bilgisayarı başkasına verilebilir ya da SyncHUB yeniden kurulabilir: eski
                        // kimlik kalırsa her açılışta aynı ret gelir. Gönderilmemiş olaylar ayrılan kişinindir
                        // (sunucu zaten reddeder) ve yeni kayıtla başkasının adına gitmemeli: silinir.
                        tracing::warn!(mesaj, "bu bilgisayarın kayıtlı olduğu çalışanın kaydı kapalı; SyncHUB kimliği siliniyor, bilgisayar yeniden kayda açılıyor");
                        gate.set_disabled(true);
                        match queue.lock().expect("kuyruk kilidi").clear() {
                            Ok(n) => tracing::info!(silinen = n, "gönderilmemiş olaylar silindi"),
                            Err(e) => tracing::error!(error = %e, "kuyruk boşaltılamadı"),
                        }
                        let kalan = state.wipe();
                        if !kalan.is_empty() {
                            tracing::error!(?kalan, "bazı dosyalar silinemedi; cihaz yine de kayıtsız sayılır");
                        }
                        return Ok(RunEnd::Departed);
                    }
                }
            }
            _ = purge.tick() => {
                let discarded = queue.lock().expect("kuyruk kilidi").take_discarded();
                if discarded > 0 {
                    tracing::warn!(atilan = discarded, "çözülemeyen kuyruk satırları atıldı (anahtar değişmiş olabilir)");
                }
                // Yeniden giriş beklenirken kayıtlar silinmez: giriş yapılınca gönderilirler.
                if *token_manager.session_ended().borrow() {
                    continue;
                }
                match queue.lock().expect("kuyruk kilidi").purge_older_than(QUEUE_RETENTION_DAYS) {
                    Ok(0) => {}
                    Ok(n) => tracing::warn!(silinen = n, "7 günden eski gönderilemeyen olaylar silindi"),
                    Err(e) => tracing::error!(error = %e, "kuyruk temizlenemedi"),
                }
            }
            () = &mut shutdown => {
                tracing::info!("durduruluyor");
                if gate.is_open() {
                    let _ = queue.lock().expect("kuyruk kilidi").push(&AgentEvent::now(EventType::AgentStop));
                }
                // Son gönderim kısa tutulur: servis yöneticisi (ve güncelleme kurulumu) durmayı bekliyor;
                // gönderilemeyenler bir sonraki açılışta gider.
                let _ = tokio::time::timeout(FINAL_FLUSH, sender.flush(&queue)).await;
                return Ok(RunEnd::Stopped);
            }
        }
    }
}

/// Cihaz sertifikalı istemci. Sertifika yenilemesi yarıda kaldıysa (yeni sertifika `.yeni` adıyla duruyor)
/// anahtarla eşleşen sertifika seçilir: TLS kütüphanesi anahtarla uyuşmayan sertifikayı kabul etmez.
fn device_client(config: &config::Config, state: &identity::StateDir) -> anyhow::Result<reqwest::Client> {
    if let Some(pem) = state.pending_identity_pem() {
        match http::device_client(config, &pem) {
            Ok(client) => {
                state.commit_pending_cert()?;
                tracing::warn!("yarıda kalan sertifika yenilemesi tamamlandı");
                return Ok(client);
            }
            Err(e) => {
                tracing::warn!(error = format!("{e:#}"), "yarıda kalan sertifika yenilemesi geri alındı; eski sertifika kullanılıyor");
                state.discard_pending_cert();
            }
        }
    }
    http::device_client(config, &state.identity_pem()?)
}

/// Aynı hatanın günlüğe her turda (30 sn) yazılmaması için: ileti değişince ya da yarım saatte bir yazılır.
#[derive(Default)]
struct RepeatLog {
    last: Option<(String, tokio::time::Instant)>,
}

impl RepeatLog {
    const EVERY: std::time::Duration = std::time::Duration::from_secs(30 * 60);

    fn should_log(&mut self, message: &str) -> bool {
        if self.last.as_ref().is_some_and(|(m, t)| m == message && t.elapsed() < Self::EVERY) {
            return false;
        }
        self.last = Some((message.to_owned(), tokio::time::Instant::now()));
        true
    }

    fn reset(&mut self) {
        if self.last.take().is_some() {
            tracing::info!("gönderim yeniden başarılı");
        }
    }
}

/// Ajanı çalıştırır; açılamazsa (bozuk ya da kilitli dosya gibi yerel bir sorun) durdurulana kadar artan
/// aralıklarla yeniden dener. Windows servisi hata koduyla durunca servis yöneticisi yeniden başlatmaz;
/// Linux'ta systemd'nin 5 saniyelik döngüsü yerine burada beklenir.
pub async fn run_until_stopped(config: &config::Config) -> anyhow::Result<RunEnd> {
    let mut wait = std::time::Duration::from_secs(30);
    loop {
        match run(config.clone()).await {
            Ok(end) => return Ok(end),
            Err(e) => {
                tracing::error!(error = format!("{e:#}"), sonra_sn = wait.as_secs(), "ajan başlatılamadı; yeniden denenecek");
                tokio::select! {
                    () = shutdown_signal() => return Ok(RunEnd::Stopped),
                    () = tokio::time::sleep(wait) => {}
                }
                wait = (wait * 2).min(std::time::Duration::from_secs(15 * 60));
            }
        }
    }
}

/// Sertifikanın bitişine `RENEW_BEFORE`'dan az kaldıysa yeniler ve istemciyi yeni kimlikle değiştirir.
async fn renew_if_due(sender: &sender::Sender, state: &identity::StateDir, config: &config::Config) -> anyhow::Result<()> {
    const RENEW_BEFORE: chrono::TimeDelta = chrono::TimeDelta::days(30);
    let mut device = state.load_device()?;
    if device.sertifika_bitis > chrono::Utc::now() + RENEW_BEFORE {
        return Ok(());
    }
    let (key, csr) = register::key_and_csr()?;
    let reg = sender.renew(&csr).await?;
    device.sertifika_bitis = reg.gecerlilik_bitis.to_utc();
    state.save_renewal(&device, &key.serialize_pem(), &reg.sertifika)?;
    sender.replace_client(http::device_client(config, &state.identity_pem()?)?);
    tracing::info!(bitis = %device.sertifika_bitis, "cihaz sertifikası yenilendi");
    Ok(())
}

/// Ctrl+C ya da (Unix'te) SIGTERM: systemd ve launchd servisi SIGTERM ile durdurur.
async fn shutdown_signal() {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("SIGTERM dinlenemedi");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let stop = STOP.get().cloned();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async { match stop { Some(s) => s.notified().await, None => std::future::pending().await } } => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::*;

    #[test]
    fn gunluk_boyutu_sinirli() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent.log");
        let mut f = RotatingFile::open(&path, 100).unwrap();
        for _ in 0..30 {
            f.write_all(b"0123456789\n").unwrap();
        }
        assert!(std::fs::metadata(&path).unwrap().len() <= 100);
        assert!(std::fs::metadata(dir.path().join("agent.log.1")).unwrap().len() <= 100);
        // Açılışta sınırı aşmış dosya hemen döndürülür.
        std::fs::write(&path, vec![b'x'; 200]).unwrap();
        let _ = RotatingFile::open(&path, 100).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
    }

    #[test]
    fn ayni_hata_tekrar_tekrar_yazilmaz() {
        let mut r = RepeatLog::default();
        assert!(r.should_log("sunucuya ulaşılamadı"));
        assert!(!r.should_log("sunucuya ulaşılamadı"));
        assert!(r.should_log("sunucu 500 döndü"));
        r.reset();
        assert!(r.should_log("sunucu 500 döndü"));
    }
}
