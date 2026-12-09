//! Sistem sürecine (ajan servisi) yerel soketle bağlanan istemci. Bağlantı koparsa yeniden bağlanır.
//! Tepsi sunucuya doğrudan bağlanmaz; bütün sunucu çağrıları buradan, sistem süreci üzerinden gider.


use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use anyhow::anyhow;
use crate::{
    event::{ClassifyInterval, WindowKind},
    ipc::{CloseReason, Message, PROTOCOL_VERSION, Request, Status},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::{broadcast, mpsc, oneshot, watch},
};

const RECONNECT: Duration = Duration::from_secs(3);
const API_TIMEOUT: Duration = Duration::from_secs(30);

pub struct AgentClient {
    outgoing: mpsc::UnboundedSender<Request>,
    pending: Mutex<HashMap<u64, oneshot::Sender<(u16, serde_json::Value)>>>,
    next_id: AtomicU64,
    /// Sistem sürecinin son bildirdiği durum; bağlı değilken None.
    pub status: watch::Receiver<Option<Status>>,
    /// Mola penceresi açılacak aralıklar.
    pub classify: broadcast::Sender<Vec<ClassifyInterval>>,
    /// Sabah planı / akşam raporu pencereleri.
    pub windows: broadcast::Sender<(WindowKind, String)>,
    /// Ajanın kapat talebi (cihaz uzaktan devre dışı bırakıldı ya da silindi); gelene kadar None.
    pub close: watch::Receiver<Option<(CloseReason, String)>>,
    close_tx: watch::Sender<Option<(CloseReason, String)>>,
    /// Bağlantı yenilenince tekrar gönderilecek son boşta bildirimi (sistem süreci yeniden başlamış olabilir).
    last_idle: Mutex<Option<Request>>,
}

/// Kanal adresi: `GTTS_SOCKET`, yoksa Linux'ta `/run/gtts-agent/agent.sock`, Windows'ta `\\.\pipe\gtts-agent`.
pub fn socket_path() -> PathBuf {
    let default = if cfg!(windows) { r"\\.\pipe\gtts-agent" } else { "/run/gtts-agent/agent.sock" };
    std::env::var_os("GTTS_SOCKET").map_or_else(|| PathBuf::from(default), PathBuf::from)
}

impl AgentClient {
    pub fn spawn(path: PathBuf) -> Arc<Self> {
        let (outgoing, rx) = mpsc::unbounded_channel();
        let (status_tx, status) = watch::channel(None);
        let (classify, _) = broadcast::channel(8);
        let (windows, _) = broadcast::channel(8);
        let (close_tx, close) = watch::channel(None);
        let client = Arc::new(Self {
            outgoing,
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            status,
            classify,
            windows,
            close,
            close_tx,
            last_idle: Mutex::new(None),
        });
        let c = client.clone();
        tokio::spawn(async move { c.run(path, rx, status_tx).await });
        client
    }

    /// Boşta/dönüş bildirimi (yanıt beklenmez).
    pub fn notify_idle(&self, req: Request) {
        *self.last_idle.lock().expect("kilit") = Some(req.clone());
        let _ = self.outgoing.send(req);
    }

    /// Ajana bağlı ve SyncHUB bu hesapta açık: sunucu çağrıları yapılabilir.
    pub fn usable(&self) -> bool {
        self.status.borrow().as_ref().is_some_and(|s| !s.hesap_kapali)
    }

    /// Bu hesapta SyncHUB'ı açmak için giriş iste (`Request::HesabiAc`); kod `status.giris` ile gelir.
    pub fn open_account(&self) {
        let _ = self.outgoing.send(Request::HesabiAc);
    }

    /// Bekleyen yeni sürümü hemen kur (`Request::Guncelle`).
    pub fn update_now(&self) {
        let _ = self.outgoing.send(Request::Guncelle);
    }

    /// Sunucu çağrısı (sistem süreci üzerinden). Dönüş: HTTP durumu ve JSON gövde.
    pub async fn api(&self, method: &str, path: &str, body: Option<serde_json::Value>) -> anyhow::Result<(u16, serde_json::Value)> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().expect("kilit").insert(id, tx);
        self.outgoing
            .send(Request::Api { id, method: method.to_owned(), path: path.to_owned(), govde: body })
            .map_err(|_| anyhow!("ajan servisi kapalı"))?;
        match tokio::time::timeout(API_TIMEOUT, rx).await {
            Ok(Ok(r)) => Ok(r),
            Ok(Err(_)) => Err(anyhow!("ajan servisiyle bağlantı koptu")),
            Err(_) => {
                self.pending.lock().expect("kilit").remove(&id);
                Err(anyhow!("ajan servisi yanıt vermedi"))
            }
        }
    }

    /// Eki ajan servisine parçalar halinde verir; ajan sunucuya yükler. Yanıt `api` ile aynı biçimdedir.
    pub async fn upload(&self, sorgu: &str, dosya_adi: &str, data: &[u8]) -> anyhow::Result<(u16, serde_json::Value)> {
        use base64::Engine;
        use crate::ipc::{ATTACHMENT_CHUNK, ATTACHMENT_MAX};
        if data.is_empty() || data.len() > ATTACHMENT_MAX {
            return Err(anyhow!("dosya boş ya da 25 MB'tan büyük"));
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().expect("kilit").insert(id, tx);
        let parts: Vec<&[u8]> = data.chunks(ATTACHMENT_CHUNK).collect();
        for (i, part) in parts.iter().enumerate() {
            self.outgoing
                .send(Request::Ek {
                    id,
                    sorgu: sorgu.to_owned(),
                    dosya_adi: dosya_adi.to_owned(),
                    parca: i as u32,
                    son: i + 1 == parts.len(),
                    veri: base64::engine::general_purpose::STANDARD.encode(part),
                })
                .map_err(|_| anyhow!("ajan servisi kapalı"))?;
        }
        // Büyük dosyanın sunucuya gitmesi zaman alır: süre dosya boyutuyla uzar.
        let timeout = API_TIMEOUT + Duration::from_secs((data.len() / (256 * 1024)) as u64);
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(r)) => Ok(r),
            Ok(Err(_)) => Err(anyhow!("ajan servisiyle bağlantı koptu")),
            Err(_) => {
                self.pending.lock().expect("kilit").remove(&id);
                Err(anyhow!("ajan servisi yanıt vermedi"))
            }
        }
    }

    async fn run(
        self: Arc<Self>,
        path: PathBuf,
        mut outgoing: mpsc::UnboundedReceiver<Request>,
        status: watch::Sender<Option<Status>>,
    ) {
        loop {
            match self.session(&path, &mut outgoing, &status).await {
                Ok(()) => tracing::info!("ajan servisi bağlantıyı kapattı"),
                Err(e) => tracing::debug!(error = %e, "ajan servisine bağlanılamadı"),
            }
            let _ = status.send(None);
            // Bekleyen çağrılar hata alır (göndericileri düşürmek alıcıyı uyandırır).
            self.pending.lock().expect("kilit").clear();
            tokio::time::sleep(RECONNECT).await;
        }
    }

    #[cfg(unix)]
    async fn session(
        &self,
        path: &Path,
        outgoing: &mut mpsc::UnboundedReceiver<Request>,
        status: &watch::Sender<Option<Status>>,
    ) -> anyhow::Result<()> {
        use anyhow::Context;
        let stream = tokio::net::UnixStream::connect(path).await.with_context(|| format!("{} açılamadı", path.display()))?;
        tracing::info!(soket = %path.display(), "ajan servisine bağlanıldı");
        self.pump(stream, outgoing, status).await
    }

    #[cfg(windows)]
    async fn session(
        &self,
        path: &Path,
        outgoing: &mut mpsc::UnboundedReceiver<Request>,
        status: &watch::Sender<Option<Status>>,
    ) -> anyhow::Result<()> {
        use tokio::net::windows::named_pipe::ClientOptions;
        /// Bütün pipe örnekleri meşgul.
        const ERROR_PIPE_BUSY: i32 = 231;
        let stream = loop {
            match ClientOptions::new().open(path.as_os_str()) {
                Ok(c) => break c,
                Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => tokio::time::sleep(Duration::from_millis(200)).await,
                Err(e) => return Err(anyhow!("{} açılamadı: {e}", path.display())),
            }
        };
        tracing::info!(pipe = %path.display(), "ajan servisine bağlanıldı");
        self.pump(stream, outgoing, status).await
    }

    async fn pump<S: tokio::io::AsyncRead + tokio::io::AsyncWrite>(
        &self,
        stream: S,
        outgoing: &mut mpsc::UnboundedReceiver<Request>,
        status: &watch::Sender<Option<Status>>,
    ) -> anyhow::Result<()> {
        let (read, mut write) = tokio::io::split(stream);
        let mut lines = BufReader::new(read).lines();

        let mut queued = Vec::new();
        while let Ok(r) = outgoing.try_recv() {
            queued.push(r);
        }
        let first = opening(self.last_idle.lock().expect("kilit").clone(), queued);
        for r in first {
            write_line(&mut write, &r).await?;
        }
        loop {
            tokio::select! {
                Some(req) = outgoing.recv() => write_line(&mut write, &req).await?,
                line = lines.next_line() => {
                    let Some(line) = line? else { return Ok(()) };
                    match serde_json::from_str::<Message>(&line) {
                        Ok(Message::Durum(s)) => { let _ = status.send(Some(s)); }
                        Ok(Message::ApiYanit { id, durum, govde }) => {
                            if let Some(tx) = self.pending.lock().expect("kilit").remove(&id) {
                                let _ = tx.send((durum, govde));
                            }
                        }
                        Ok(Message::Siniflandir { araliklar }) => { let _ = self.classify.send(araliklar); }
                        Ok(Message::Pencere { pencere, tarih }) => { let _ = self.windows.send((pencere, tarih)); }
                        Ok(Message::Hata { mesaj }) => tracing::warn!(mesaj, "ajan servisi hata bildirdi"),
                        Ok(Message::Kapat { neden, mesaj }) => {
                            tracing::warn!(?neden, mesaj, "ajan servisi masaüstü uygulamalarının kapanmasını istedi");
                            let _ = self.close_tx.send(Some((neden, mesaj)));
                        }
                        Err(e) => tracing::warn!(error = %e, "ajan servisinden okunamayan mesaj"),
                    }
                }
            }
        }
    }
}

/// Bağlantı açılınca gönderilecekler: selamlama, gerekirse son boşta bildirimi (sistem süreci yeniden
/// başlamış olabilir), sonra bağlantı yokken kuyruğa girenler sırasıyla. Son boşta bildirimi kuyrukta
/// zaten varsa yeniden eklenmez: tepsi açılır açılmaz boşta algılayınca IDLE_START iki kez gidiyordu
/// (Windows 11'de görüldü).
fn opening(last_idle: Option<Request>, queued: Vec<Request>) -> Vec<Request> {
    let mut first = vec![Request::Merhaba { surum: PROTOCOL_VERSION }];
    if let Some(r @ Request::Bosta { .. }) = last_idle
        && !queued.contains(&r)
    {
        first.push(r);
    }
    first.extend(queued);
    first
}

async fn write_line(w: &mut (impl AsyncWriteExt + Unpin), req: &Request) -> anyhow::Result<()> {
    let mut line = serde_json::to_vec(req)?;
    line.push(b'\n');
    w.write_all(&line).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use chrono::{DateTime, FixedOffset};

    use super::*;

    fn t(s: &str) -> DateTime<FixedOffset> {
        DateTime::parse_from_rfc3339(s).unwrap()
    }

    fn idle(at: &str) -> Request {
        Request::Bosta { son_girdi: t(at) }
    }

    #[test]
    fn bagliyken_kuyruktaki_bosta_bir_kez_gider() {
        let b = idle("2026-12-03T13:19:38+00:00");
        let out = opening(Some(b.clone()), vec![b.clone()]);
        assert_eq!(out.iter().filter(|r| **r == b).count(), 1);
        assert!(matches!(out[0], Request::Merhaba { .. }));
    }

    #[test]
    fn yeniden_baglaninca_son_bosta_yeniden_gonderilir() {
        let b = idle("2026-12-03T13:19:38+00:00");
        let out = opening(Some(b.clone()), vec![]);
        assert_eq!(out.len(), 2);
        assert_eq!(out[1], b);
    }

    #[test]
    fn kuyruk_sirasi_korunur_ve_donus_sonrasi_bosta_tekrarlanmaz() {
        let (b1, b2) = (idle("2026-12-03T13:00:00+00:00"), idle("2026-12-03T13:30:00+00:00"));
        let d = Request::Dondu { zaman: t("2026-12-03T13:10:00+00:00") };
        let out = opening(Some(b2.clone()), vec![b1.clone(), d.clone(), b2.clone()]);
        assert_eq!(&out[1..], &[b1, d, b2]);
        // Son durum dönüşse bir şey eklenmez.
        let out = opening(Some(Request::Dondu { zaman: t("2026-12-03T13:10:00+00:00") }), vec![]);
        assert_eq!(out.len(), 1);
    }
}
