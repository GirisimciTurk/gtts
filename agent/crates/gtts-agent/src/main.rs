//! GTTS ajanı — sistem süreci.
//!
//! Olayları platform toplayıcılarından alır, yerel kuyruğa yazar ve Zaman Servisine
//! toplu olarak gönderir. Tepsi simgesi ve pencereler ayrı bir kullanıcı sürecinde
//! (Tauri) çalışacaktır; bu süreç onlarla yerel bir kanaldan konuşacaktır.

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

/// Ajanın neden durduğu.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunEnd {
    /// Servis durduruldu (SIGTERM, servis yöneticisi).
    Stopped,
    /// Yönetici cihazı uzaktan sildi; bu bilgisayardaki GTTS kimliği silindi.
    Deleted,
    /// Cihazın çalışanı ayrıldı; GTTS kimliği silindi, bilgisayar yeniden kayda açılır.
    Departed,
}

const USAGE: &str = "Kullanım:
  gtts-agent                          ajanı çalıştırır (önce kayıt gerekir)
  gtts-agent register --sahiplik S    CRM'e giriş yapar ve cihazı kaydeder (S: SIRKET | KISISEL)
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
    match file.and_then(|p| std::fs::OpenOptions::new().create(true).append(true).open(p).ok()) {
        Some(f) => registry.with(tracing_subscriber::fmt::layer().with_ansi(false).with_writer(Mutex::new(f))).init(),
        None => registry.with(tracing_subscriber::fmt::layer()).init(),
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
        [] => run(config).await.map(|_| ()),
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
    let device = state.load_device()?;
    let tokens = state.load_tokens()?.context("tokens.json yok; `gtts-agent register` ile yeniden giriş yapın")?;
    let oidc = oauth::Oidc::discover(http::crm_client(&config)?, &config.crm_issuer).await?;
    let token_manager = Arc::new(oauth::TokenManager::new(oidc, state.clone(), tokens));
    let ownership: Ownership = device.sahiplik.parse().map_err(anyhow::Error::msg)?;
    let gate = Arc::new(gate::Gate::new(ownership, state.clone()));
    let (notify, _) = tokio::sync::broadcast::channel::<gtts_agent_core::ipc::Message>(64);
    let sender = Arc::new(sender::Sender::new(
        http::device_client(&config, &state.identity_pem()?)?,
        &config.server_url,
        device.device_id,
        token_manager,
        gate.clone(),
        notify.clone(),
    ));
    // Sertifika yenileme: bitişe 30 günden az kaldıysa açılışta ve günde bir.
    {
        let (sender, state, config) = (sender.clone(), state.clone(), config.clone());
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(24 * 60 * 60));
            loop {
                tick.tick().await;
                if let Err(e) = renew_if_due(&sender, &state, &config).await {
                    tracing::warn!(error = %e, "cihaz sertifikası yenilenemedi; yarın tekrar denenecek");
                }
            }
        });
    }

    let queue_path = config.queue_path();
    let queue_key = keystore::queue_key(state.root())?;
    let queue = Arc::new(Mutex::new(
        Queue::open(&queue_path, &queue_key).with_context(|| format!("kuyruk açılamadı: {}", queue_path.display()))?,
    ));
    tracing::info!(sunucu = %config.server_url, cihaz = %device.device_id, sahiplik = %device.sahiplik, "ajan başladı");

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

    // Ayarlar (boşta eşiği, kişisel cihaz toplama pencereleri): açılışta ve saatte bir. Cihaz uzaktan devre
    // dışı bırakıldıysa 5 dakikada bir: yeniden etkinleştirilince yanıt başarılı olur ve kayıt sürer.
    let settings_sender = sender.clone();
    #[cfg(windows)]
    let (update_server, update_root) = (config.server_url.clone(), state.root().to_path_buf());
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(DISABLED_PROBE);
        let mut last: Option<tokio::time::Instant> = None;
        loop {
            tick.tick().await;
            let disabled = matches!(settings_sender.remote_now(), sender::Remote::Disabled(_));
            if !disabled && last.is_some_and(|t| t.elapsed() < SETTINGS_REFRESH) {
                continue;
            }
            last = Some(tokio::time::Instant::now());
            match settings_sender.refresh_settings().await {
                // Windows'ta yeni ajan sürümü duyurulduysa indirilip kurulur (Linux'ta paket deposundan).
                #[cfg(windows)]
                Ok(Some(offer)) => {
                    if let Err(e) = update::apply(&settings_sender.http_client(), &update_server, &update_root, &offer).await {
                        tracing::warn!(error = format!("{e:#}"), surum = %offer.surum, "ajan güncellenemedi; sonra yeniden denenecek");
                    }
                }
                Ok(_) => {}
                Err(sender::SendError::Disabled(_) | sender::SendError::Deleted(_) | sender::SendError::Departed(_)) => {}
                Err(e) => tracing::warn!(error = %e, "ajan ayarları alınamadı; son bilinen ayarlar geçerli"),
            }
        }
    });

    let (tx, mut rx) = mpsc::channel::<AgentEvent>(256);
    let present = platform::spawn_collectors(tx.clone());
    // Tepsinin bildirdiği boşta durumu: boştayken HEARTBEAT gönderilmez.
    let idle = Arc::new(std::sync::atomic::AtomicBool::new(false));

    let ipc = {
        let ipc = Arc::new(ipc_server::IpcState {
            sender: sender.clone(),
            gate: gate.clone(),
            events: tx.clone(),
            idle: idle.clone(),
            notify: notify.clone(),
            device_id: device.device_id,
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
        tokio::spawn(async move {
            let mut last = None;
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(30));
            loop {
                tick.tick().await;
                let status = watcher.status();
                #[cfg(windows)]
                if status.mesaide && platform::tray_launch::SERVICE.load(std::sync::atomic::Ordering::Relaxed) {
                    let _ = tokio::task::spawn_blocking(platform::tray_launch::ensure_tray_in_sessions).await;
                }
                if last.as_ref() != Some(&status) {
                    let _ = watcher.notify.send(Message::Durum(status.clone()));
                    last = Some(status);
                }
            }
        });
        ipc
    };

    // HEARTBEAT: kullanıcı başındayken 5 dakikada bir. Ekran kilitliyken, uykudayken ya da boştayken
    // (tepsi bildirir) gönderilmez; aksi halde sunucu o süreyi aktif sayardı. Durum 30 sn'de bir
    // yoklanır, böylece ajan yeniden başladığında ilk HEARTBEAT 5 dakika beklemez.
    let hb_tx = tx.clone();
    let hb_gate = gate.clone();
    let hb_idle = idle.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(30));
        let mut last: Option<tokio::time::Instant> = None;
        loop {
            tick.tick().await;
            if !present.load(std::sync::atomic::Ordering::Relaxed)
                || hb_idle.load(std::sync::atomic::Ordering::Relaxed)
                || !hb_gate.is_open()
            {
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

    // Toplayıcılardan gelen her olay önce kuyruğa yazılır. Kişisel cihazda toplama penceresi
    // dışındaki olaylar hiç yazılmaz.
    let q = queue.clone();
    let q_gate = gate.clone();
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

    let mut flush = tokio::time::interval(config.flush_interval);
    let mut purge = tokio::time::interval(std::time::Duration::from_secs(6 * 60 * 60));
    let mut remote = sender.remote();

    loop {
        tokio::select! {
            _ = flush.tick() => {
                match sender.flush(&queue).await {
                    Ok(()) => {}
                    Err(sender::SendError::Disabled(_) | sender::SendError::Deleted(_) | sender::SendError::Departed(_)) => {}
                    Err(e @ (sender::SendError::Rejected(..) | sender::SendError::Token(oauth::TokenError::SessionEnded))) => {
                        tracing::error!(error = %e, "gönderim reddedildi; olaylar kuyrukta bekliyor");
                    }
                    Err(e) => tracing::warn!(error = %e, "gönderim başarısız; olaylar kuyrukta bekliyor"),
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
                        platform::tray_launch::ensure_tray_in_sessions();
                    }
                    sender::Remote::Deleted(mesaj) => {
                        tracing::warn!(mesaj, "cihaz yönetici tarafından silindi; masaüstü uygulamaları kapatılıyor ve GTTS kimliği siliniyor");
                        gate.set_disabled(true);
                        let _ = notify.send(Message::Kapat { neden: CloseReason::Silindi, mesaj });
                        tokio::time::sleep(CLOSE_DELIVERY).await;
                        match queue.lock().expect("kuyruk kilidi").clear() {
                            Ok(n) => tracing::info!(silinen = n, "gönderilmemiş olaylar silindi"),
                            Err(e) => tracing::error!(error = %e, "kuyruk boşaltılamadı"),
                        }
                        let kalan = state.wipe();
                        if kalan.is_empty() {
                            tracing::warn!("bu bilgisayardaki GTTS kimliği ve gönderilmemiş kayıtlar silindi; ajan duruyor");
                        } else {
                            tracing::error!(?kalan, "bazı dosyalar silinemedi; cihaz yine de kayıtsız sayılır");
                        }
                        return Ok(RunEnd::Deleted);
                    }
                    sender::Remote::Departed(mesaj) => {
                        // İşten ayrılanın bilgisayarı başkasına verilebilir ya da GTTS yeniden kurulabilir: eski
                        // kimlik kalırsa her açılışta aynı ret gelir. Gönderilmemiş olaylar ayrılan kişinindir
                        // (sunucu zaten reddeder) ve yeni kayıtla başkasının adına gitmemeli: silinir.
                        tracing::warn!(mesaj, "bu bilgisayarın kayıtlı olduğu çalışanın kaydı kapalı; GTTS kimliği siliniyor, bilgisayar yeniden kayda açılıyor");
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
                match queue.lock().expect("kuyruk kilidi").purge_older_than(QUEUE_RETENTION_DAYS) {
                    Ok(0) => {}
                    Ok(n) => tracing::warn!(silinen = n, "7 günden eski gönderilemeyen olaylar silindi"),
                    Err(e) => tracing::error!(error = %e, "kuyruk temizlenemedi"),
                }
            }
            _ = shutdown_signal() => {
                tracing::info!("durduruluyor");
                if gate.is_open() {
                    let _ = queue.lock().expect("kuyruk kilidi").push(&AgentEvent::now(EventType::AgentStop));
                }
                let _ = sender.flush(&queue).await;
                return Ok(RunEnd::Stopped);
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
