//! Sistem sürecinin yerel soket sunucusu (Unix). Tepsi uygulaması (kullanıcı süreci) buraya bağlanır:
//! boşta algılama bildirimlerini gönderir, sunucu çağrılarını bu süreç üzerinden yapar ve mola
//! penceresi bildirimlerini alır. Bkz. `gtts_agent_core::ipc`.
//!
//! Güvenlik: soket herkese açık izinlidir (0666) ama her bağlantının kullanıcısı işletim sisteminden
//! (SO_PEERCRED) okunur; yalnızca bu bilgisayarda yerel grafik oturumu olan kullanıcılar kabul edilir.
//! Tepsi yalnızca izinli `/agent/...` yollarını çağırabilir; kayıt ve olay gönderimi yapamaz.

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use anyhow::Context;
use gtts_agent_core::{
    event::{AgentEvent, EventType},
    ipc::{Message, PROTOCOL_VERSION, Request, Status, api_path_allowed},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    sync::{broadcast, mpsc},
};

use crate::{gate::Gate, platform, sender::Sender};

/// Bir mesajın en fazla boyutu (bayt); daha uzun satır bağlantıyı kapatır.
const MAX_LINE: usize = 256 * 1024;

pub struct IpcState {
    pub sender: Arc<Sender>,
    pub gate: Arc<Gate>,
    pub events: mpsc::Sender<AgentEvent>,
    /// Tepsinin bildirdiği boşta durumu (HEARTBEAT boştayken gönderilmez).
    pub idle: Arc<AtomicBool>,
    /// Tüm bağlı tepsilere giden bildirimler (durum, mola penceresi).
    pub notify: broadcast::Sender<Message>,
    pub device_id: uuid::Uuid,
    pub sahiplik: String,
}

impl IpcState {
    pub fn status(&self) -> Status {
        Status {
            surum: PROTOCOL_VERSION,
            device_id: self.device_id,
            sahiplik: self.sahiplik.clone(),
            toplaniyor: self.gate.is_open(),
            bosta_esigi_sn: self.gate.idle_threshold_sn(),
            sunucuya_bagli: self.sender.is_connected(),
        }
    }
}

pub fn default_socket_path() -> PathBuf {
    PathBuf::from("/run/gtts-agent/agent.sock")
}

/// Soketi açar ve bağlantıları kabul eden görevi başlatır.
pub fn spawn(path: &Path, state: Arc<IpcState>) -> anyhow::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("{} oluşturulamadı", dir.display()))?;
    }
    // Önceki çalıştırmadan kalan soket dosyası.
    let _ = std::fs::remove_file(path);
    let listener = UnixListener::bind(path).with_context(|| format!("soket açılamadı: {}", path.display()))?;
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o666))?;
    }
    tracing::info!(soket = %path.display(), "tepsi kanalı dinleniyor");

    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let state = state.clone();
                    tokio::spawn(async move {
                        if let Err(e) = serve(stream, state).await {
                            tracing::debug!(error = %e, "tepsi bağlantısı kapandı");
                        }
                    });
                }
                Err(e) => tracing::warn!(error = %e, "tepsi bağlantısı kabul edilemedi"),
            }
        }
    });
    Ok(())
}

async fn authorized(stream: &UnixStream) -> Option<u32> {
    let uid = stream.peer_cred().ok()?.uid();
    // Ajanla aynı kullanıcı (geliştirme) ya da yerel grafik oturumu olan kullanıcı.
    if uid == own_uid() || platform::uid_has_local_session(uid).await {
        Some(uid)
    } else {
        None
    }
}

fn own_uid() -> u32 {
    // SAFETY: getuid her zaman başarılıdır ve bellek erişimi yapmaz.
    unsafe { libc::getuid() }
}

async fn send(w: &mut (impl AsyncWriteExt + Unpin), msg: &Message) -> std::io::Result<()> {
    let mut line = serde_json::to_vec(msg).expect("mesaj serileştirilir");
    line.push(b'\n');
    w.write_all(&line).await
}

async fn serve(stream: UnixStream, state: Arc<IpcState>) -> anyhow::Result<()> {
    let Some(uid) = authorized(&stream).await else {
        tracing::warn!("yerel oturumu olmayan bir kullanıcı tepsi kanalına bağlanmak istedi; reddedildi");
        return Ok(());
    };
    tracing::info!(uid, "tepsi bağlandı");
    let (read, mut write) = stream.into_split();
    let mut lines = BufReader::new(read).lines();
    let mut notify = state.notify.subscribe();
    let (reply_tx, mut reply_rx) = mpsc::channel::<Message>(32);

    send(&mut write, &Message::Durum(state.status())).await?;
    loop {
        tokio::select! {
            line = lines.next_line() => {
                let Some(line) = line? else { return Ok(()) };
                if line.len() > MAX_LINE {
                    anyhow::bail!("mesaj çok uzun");
                }
                match serde_json::from_str::<Request>(&line) {
                    Ok(req) => handle(req, &state, &reply_tx).await,
                    Err(e) => send(&mut write, &Message::Hata { mesaj: format!("mesaj okunamadı: {e}") }).await?,
                }
            }
            Some(msg) = reply_rx.recv() => send(&mut write, &msg).await?,
            msg = notify.recv() => match msg {
                Ok(msg) => send(&mut write, &msg).await?,
                Err(broadcast::error::RecvError::Lagged(_)) => send(&mut write, &Message::Durum(state.status())).await?,
                Err(broadcast::error::RecvError::Closed) => return Ok(()),
            },
        }
    }
}

async fn handle(req: Request, state: &Arc<IpcState>, reply: &mpsc::Sender<Message>) {
    match req {
        Request::Merhaba { surum } => {
            let msg = if surum == PROTOCOL_VERSION {
                Message::Durum(state.status())
            } else {
                Message::Hata { mesaj: format!("tepsi sürümü {surum}, ajan sürümü {PROTOCOL_VERSION}; tepsi güncellenmeli") }
            };
            let _ = reply.send(msg).await;
        }
        Request::Bosta { son_girdi } => {
            state.idle.store(true, Ordering::Relaxed);
            let _ = state.events.send(AgentEvent::at(EventType::IdleStart, son_girdi)).await;
        }
        Request::Dondu { zaman } => {
            state.idle.store(false, Ordering::Relaxed);
            let _ = state.events.send(AgentEvent::at(EventType::IdleEnd, zaman)).await;
        }
        Request::Api { id, method, path, govde } => {
            if !api_path_allowed(&method, &path) {
                let _ = reply.send(Message::ApiYanit { id, durum: 403, govde: serde_json::json!({ "hata": "Bu yol tepsiden çağrılamaz" }) }).await;
                return;
            }
            // Sunucu çağrısı bağlantıyı bekletmesin: yanıt hazır olunca kanala yazılır.
            let (state, reply) = (state.clone(), reply.clone());
            tokio::spawn(async move {
                let msg = match state.sender.api(&method, &path, govde).await {
                    Ok((durum, govde)) => Message::ApiYanit { id, durum, govde },
                    Err(e) => Message::ApiYanit { id, durum: 502, govde: serde_json::json!({ "hata": e.to_string() }) },
                };
                // "Güne başla" ve günü kapatma kişisel cihazın toplama pencerelerini değiştirir:
                // ayarlar hemen yenilenir ve yeni durum bütün tepsilere bildirilir.
                if matches!(&msg, Message::ApiYanit { durum: 200, .. })
                    && path.starts_with("/agent/day/")
                    && (path.ends_with("/start") || path.ends_with("/close"))
                {
                    if let Err(e) = state.sender.refresh_settings().await {
                        tracing::warn!(error = %e, "ayarlar yenilenemedi");
                    }
                    let _ = state.notify.send(Message::Durum(state.status()));
                }
                let _ = reply.send(msg).await;
            });
        }
    }
}
