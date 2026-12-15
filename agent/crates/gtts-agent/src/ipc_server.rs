//! Sistem sürecinin yerel kanal sunucusu (Unix soketi; Windows'ta named pipe). Tepsi uygulaması
//! (kullanıcı süreci) buraya bağlanır:
//! boşta algılama bildirimlerini gönderir, sunucu çağrılarını bu süreç üzerinden yapar ve mola
//! penceresi bildirimlerini alır. Bkz. `gtts_agent_core::ipc`.
//!
//! Güvenlik (Unix): soket herkese açık izinlidir (0666) ama her bağlantının kullanıcısı işletim
//! sisteminden (SO_PEERCRED) okunur; yalnızca bu bilgisayarda yerel grafik oturumu olan kullanıcılar
//! kabul edilir. Windows: pipe'a yalnızca SYSTEM, yöneticiler ve etkileşimli kullanıcılar erişebilir
//! (güvenlik tanımlayıcısı) ve bağlanan sürecin etkileşimli bir oturumda (session 0 değil) olduğu denetlenir.
//! Tepsi yalnızca izinli `/agent/...` yollarını çağırabilir; kayıt ve olay gönderimi yapamaz.
//!
//! Bağlananın işletim sistemi hesabı (Linux uid, Windows SID) SyncHUB'ın açık olduğu hesaplardan değilse
//! (`crate::accounts`) bağlantı kilitlidir: durumda `hesap_kapali`, sunucu çağrıları ve ekler reddedilir,
//! boşta bildirimleri yok sayılır, mola ve plan pencereleri gönderilmez. Tepsi `HesabiAc` isteyince CRM
//! girişi başlar; giriş yapan bilgisayarın sahibiyse hesap eklenir ve bağlantı açılır.

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

use anyhow::Context;
use gtts_agent_core::{
    event::{AgentEvent, EventType},
    ipc::{
        ATTACHMENT_CHUNK, ATTACHMENT_MAX, CloseReason, Login, Message, PROTOCOL_VERSION, Request, Status, api_path_allowed,
        attachment_query_allowed,
    },
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{broadcast, mpsc, watch},
};

use crate::{
    gate::Gate,
    oauth::TokenError,
    relogin::Relogin,
    sender::{Remote, SendError, Sender},
};

/// Bir mesajın en fazla boyutu (bayt); daha uzun satır bağlantıyı kapatır.
const MAX_LINE: usize = 256 * 1024;
/// Bir bağlantıda aynı anda birleştirilen en fazla ek (bellek sınırı: 2 × 25 MB).
const MAX_UPLOADS: usize = 2;

/// Parçaları gelmekte olan ek.
struct Upload {
    sorgu: String,
    dosya_adi: String,
    next: u32,
    data: Vec<u8>,
}

/// Tepsilerin bildirdiği boşta durumu, bağlantı başına. Kullanıcı bağlı tepsilerden en az birinde etkinse
/// etkin sayılır; bağlı tepsi yoksa boşta sayılmaz (kilit ve uyku olayları yine geçerlidir). Bağlantı
/// kapanınca kaydı silinir: oturumu kapanan ya da çöken tepsinin son "boşta" bildirimi kalıcı olmaz ve yeni
/// oturumda HEARTBEAT'leri durdurmaz.
#[derive(Default)]
pub struct Idle {
    conns: Mutex<HashMap<u64, bool>>,
    next: AtomicU64,
}

impl Idle {
    pub fn is_idle(&self) -> bool {
        let conns = self.conns.lock().expect("boşta kilidi");
        !conns.is_empty() && conns.values().all(|&idle| idle)
    }

    fn connect(&self) -> u64 {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        self.conns.lock().expect("boşta kilidi").insert(id, false);
        id
    }

    fn set(&self, conn: u64, idle: bool) {
        if let Some(v) = self.conns.lock().expect("boşta kilidi").get_mut(&conn) {
            *v = idle;
        }
    }

    fn disconnect(&self, conn: u64) {
        self.conns.lock().expect("boşta kilidi").remove(&conn);
    }
}

/// Bağlantı kapanınca (hata ya da tepsinin çıkışı) boşta kaydını siler.
struct Connection<'a> {
    idle: &'a Idle,
    id: u64,
}

impl Drop for Connection<'_> {
    fn drop(&mut self) {
        self.idle.disconnect(self.id);
    }
}

pub struct IpcState {
    pub sender: Arc<Sender>,
    pub gate: Arc<Gate>,
    pub events: mpsc::Sender<AgentEvent>,
    /// Tepsilerin bildirdiği boşta durumu (HEARTBEAT boştayken gönderilmez).
    pub idle: Arc<Idle>,
    /// Tüm bağlı tepsilere giden bildirimler (durum, mola penceresi).
    pub notify: broadcast::Sender<Message>,
    pub device_id: uuid::Uuid,
    /// Gönderilmeyi bekleyen kayıtlar (sayısı tepside gösterilir).
    pub queue: Arc<Mutex<gtts_agent_core::queue::Queue>>,
    /// CRM oturumu bittiyse yeniden giriş.
    pub relogin: Arc<Relogin>,
    pub session_ended: tokio::sync::watch::Receiver<bool>,
    /// SyncHUB'ın açık olduğu işletim sistemi hesapları.
    pub accounts: Arc<crate::accounts::Accounts>,
    /// Hesap açma girişi için (CRM cihaz akışı; başarılıysa token'lar da yenilenir).
    pub tokens: Arc<crate::oauth::TokenManager>,
    /// Kurulmayı bekleyen yeni sürüm ve "Şimdi güncelle" isteği.
    pub update: Arc<crate::update::Pending>,
}

impl IpcState {
    pub fn status(&self) -> Status {
        let (mesaide, sonraki_mesai) = self.gate.work_window();
        let ended = *self.session_ended.borrow();
        let giris = if ended { self.relogin.current() } else { None };
        let (sorun_turu, sorun) = match self.relogin.rejected() {
            Some(r) => (Some("HESAP"), Some(r)),
            None if ended && giris.is_none() => {
                (Some("OTURUM"), Some("SyncHUB oturumun sona erdi; birazdan tarayıcıda giriş sayfası açılacak, oradan giriş yap.".to_owned()))
            }
            None => match self.sender.problem() {
                Some(p) => (Some("SUNUCU"), Some(p)),
                None => (None, None),
            },
        };
        Status {
            surum: PROTOCOL_VERSION,
            device_id: self.device_id,
            sahiplik: self.gate.ownership().as_str().to_owned(),
            toplaniyor: self.gate.is_open(),
            bosta_esigi_sn: self.gate.idle_threshold_sn(),
            sunucuya_bagli: self.sender.is_connected(),
            mesaide,
            sonraki_mesai,
            giris,
            sorun,
            saat_farki_sn: self.sender.clock_offset(),
            bekleyen: self.queue.lock().expect("kuyruk kilidi").len().map_or(0, |n| n as u64),
            hesap_kapali: false,
            guncelleme: self.update.version(),
            sorun_turu: sorun_turu.map(str::to_owned),
        }
    }

    /// Kilitli hesabın tepsisine giden durum: çalışanın kayıt bilgisi yok; `giris` hesap açma girişinin
    /// kodu, `sorun` son denemenin sonucu.
    fn locked_status(&self, giris: Option<Login>, sorun: Option<String>) -> Status {
        Status {
            surum: PROTOCOL_VERSION,
            device_id: self.device_id,
            sahiplik: self.gate.ownership().as_str().to_owned(),
            toplaniyor: false,
            bosta_esigi_sn: self.gate.idle_threshold_sn(),
            sunucuya_bagli: self.sender.is_connected(),
            mesaide: false,
            sonraki_mesai: None,
            giris,
            sorun,
            saat_farki_sn: None,
            bekleyen: 0,
            hesap_kapali: true,
            guncelleme: None,
            sorun_turu: None,
        }
    }

    /// Cihaz uzaktan devre dışı bırakıldıysa ya da silindiyse tepsiye gidecek kapat talebi.
    pub fn close_request(&self) -> Option<Message> {
        match self.sender.remote_now() {
            Remote::Normal => None,
            Remote::Disabled(mesaj) => Some(Message::Kapat { neden: CloseReason::DevreDisi, mesaj }),
            Remote::Deleted(mesaj) => Some(Message::Kapat { neden: CloseReason::Silindi, mesaj }),
            // Tepsi açık kalır: ajan yeniden kayda geçince "Bu bilgisayarı kaydet" gösterir.
            Remote::Departed(_) => None,
        }
    }
}

/// Sunucuya ulaşılamayan ya da ajanın reddettiği çağrının pencereye dönen gövdesi (502): pencere `kod`a göre
/// anlaşılır bir ileti gösterir; teknik ayrıntı yalnızca hata kaydı içindir.
fn error_body(e: &SendError) -> serde_json::Value {
    let (kod, hata) = match e {
        SendError::Token(TokenError::SessionEnded) => {
            ("OTURUM_BITTI", "SyncHUB oturumun sona erdi; saatin yanındaki SyncHUB simgesinden yeniden giriş yap.")
        }
        SendError::Disabled(_) => ("CIHAZ_DEVRE_DISI", "Sistem yöneticisi bu bilgisayarda SyncHUB'ı durdurdu; kayıt yapılmıyor."),
        SendError::Deleted(_) => ("CIHAZ_SILINDI", "Sistem yöneticisi bu bilgisayarın SyncHUB kaydını sildi."),
        SendError::Departed(_) => ("CALISAN_KAYDI_KAPALI", "Bu bilgisayarın kayıtlı olduğu çalışanın kaydı kapalı."),
        SendError::Rejected(..) => ("REDDEDILDI", "Sunucu bu bilgisayarın isteğini kabul etmedi."),
        SendError::Token(TokenError::Other(_)) | SendError::Other(_) => {
            ("CEVRIMDISI", "Sunucuya ulaşılamadı; bağlantı gelince yeniden dene.")
        }
    };
    serde_json::json!({ "hata": hata, "kod": kod, "ayrinti": e.to_string() })
}

/// Tepsiden gelen hatalar (`{"hatalar": [ErrorEntry…]}`, en fazla 50) ajanın hata kaydına alınır. Kaynak
/// yalnızca TEPSI ya da PENCERE olabilir; iletiler kısaltılır.
fn accept_client_errors(govde: Option<&serde_json::Value>) -> usize {
    let Some(list) = govde.and_then(|g| g.get("hatalar")).and_then(|h| h.as_array()) else { return 0 };
    let mut n = 0;
    for v in list.iter().take(gtts_agent_core::errors::MAX_BATCH) {
        let Ok(mut e) = serde_json::from_value::<gtts_agent_core::errors::ErrorEntry>(v.clone()) else { continue };
        if e.kaynak != "PENCERE" {
            e.kaynak = "TEPSI".into();
        }
        if !matches!(e.duzey.as_str(), "UYARI" | "HATA" | "COKME") || e.bilesen.is_empty() || e.mesaj.is_empty() {
            continue;
        }
        e.bilesen = e.bilesen.chars().take(200).collect();
        e.mesaj = e.mesaj.chars().take(2000).collect();
        e.adet = e.adet.max(1);
        crate::ERRORS.add(e);
        n += 1;
    }
    n
}

/// Başarılı yanıttan sonra ajan ayarlarını yenileyen çağrılar.
fn refreshes_settings(path: &str) -> bool {
    path == "/agent/device/ownership" || (path.starts_with("/agent/day/") && (path.ends_with("/start") || path.ends_with("/pause") || path.ends_with("/close")))
}

/// "Sorun bildir" gövdesi: `tanilama_ekle` true ise ajanın tanılama bilgisi `tanilama`ya eklenir
/// (pencerenin verdiği alanların üstüne yazılır); alan sunucuya gönderilmez.
fn feedback_body(mut govde: serde_json::Value, status: &Status, uyarilar: &[String], isletim_sistemi: &str) -> serde_json::Value {
    let Some(obj) = govde.as_object_mut() else { return govde };
    let ekle = obj.remove("tanilama_ekle").and_then(|v| v.as_bool()).unwrap_or(false);
    if !ekle {
        obj.remove("tanilama");
        return govde;
    }
    let mut tanilama = match obj.remove("tanilama") {
        Some(serde_json::Value::Object(m)) => m,
        _ => serde_json::Map::new(),
    };
    let ajan = serde_json::json!({
        "surum": crate::update::VERSION,
        "isletim_sistemi": isletim_sistemi,
        "mimari": std::env::consts::ARCH,
        "cihaz": status.device_id,
        "sahiplik": status.sahiplik,
        "kayit_yapiliyor": status.toplaniyor,
        "sunucuya_bagli": status.sunucuya_bagli,
        "bosta_esigi_sn": status.bosta_esigi_sn,
        "son_uyarilar": uyarilar,
    });
    if let serde_json::Value::Object(m) = ajan {
        tanilama.extend(m);
    }
    obj.insert("tanilama".into(), serde_json::Value::Object(tanilama));
    govde
}

/// Kanalın varsayılan adresi: Unix soket yolu ya da Windows pipe adı.
pub fn default_endpoint() -> String {
    if cfg!(windows) { r"\\.\pipe\gtts-agent".to_owned() } else { "/run/gtts-agent/agent.sock".to_owned() }
}

/// Kanalı açar ve bağlantıları kabul eden görevi başlatır.
#[cfg(unix)]
pub fn spawn(endpoint: &str, state: Arc<IpcState>) -> anyhow::Result<()> {
    use std::path::Path;
    let path = Path::new(endpoint);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("{} oluşturulamadı", dir.display()))?;
    }
    // Önceki çalıştırmadan kalan soket dosyası.
    let _ = std::fs::remove_file(path);
    let listener = tokio::net::UnixListener::bind(path).with_context(|| format!("soket açılamadı: {}", path.display()))?;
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
                        let Some(uid) = authorized_unix(&stream).await else {
                            tracing::warn!("yerel oturumu olmayan bir kullanıcı tepsi kanalına bağlanmak istedi; reddedildi");
                            return;
                        };
                        tracing::info!(uid, "tepsi bağlandı");
                        // SAFETY: getuid her zaman başarılıdır.
                        let own = unsafe { libc::getuid() };
                        // Ajanla aynı kullanıcı (geliştirme) hesap denetimine girmez.
                        let account = (uid != own).then(|| crate::accounts::unix_account(uid));
                        if let Some(a) = &account {
                            state.accounts.bind_if_unbound(a);
                        }
                        if let Err(e) = serve(stream, state, account).await {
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

#[cfg(unix)]
async fn authorized_unix(stream: &tokio::net::UnixStream) -> Option<u32> {
    let uid = stream.peer_cred().ok()?.uid();
    // SAFETY: getuid her zaman başarılıdır ve bellek erişimi yapmaz.
    let own = unsafe { libc::getuid() };
    // Ajanla aynı kullanıcı (geliştirme) ya da yerel grafik oturumu olan kullanıcı.
    (uid == own || crate::platform::uid_has_local_session(uid).await).then_some(uid)
}

#[cfg(windows)]
pub fn spawn(endpoint: &str, state: Arc<IpcState>) -> anyhow::Result<()> {
    let name = endpoint.to_owned();
    let mut server = crate::platform::pipe::create(&name, true).with_context(|| format!("pipe açılamadı: {name}"))?;
    tracing::info!(pipe = %name, "tepsi kanalı dinleniyor");
    tokio::spawn(async move {
        loop {
            if let Err(e) = server.connect().await {
                tracing::warn!(error = %e, "tepsi bağlantısı kabul edilemedi");
                continue;
            }
            let connected = server;
            server = match crate::platform::pipe::create(&name, false) {
                Ok(s) => s,
                Err(e) => return tracing::error!(error = %e, "yeni pipe örneği açılamadı; tepsi kanalı durdu"),
            };
            let state = state.clone();
            tokio::spawn(async move {
                let Some((session, pid)) = crate::platform::pipe::client_session(&connected) else {
                    return tracing::warn!("servis oturumundan tepsi kanalına bağlanma girişimi reddedildi");
                };
                let Some(account) = crate::platform::account_windows::process_account(pid) else {
                    return tracing::warn!(oturum = session, "tepsi kanalına bağlanan sürecin hesabı okunamadı; reddedildi");
                };
                tracing::info!(oturum = session, "tepsi bağlandı");
                // Eski kayıt: ilk hesap ekranın başındaki (fiziksel konsol) oturumdan bağlanan tepsininki.
                if crate::platform::account_windows::console_session() == Some(session) {
                    state.accounts.bind_if_unbound(&account);
                }
                if let Err(e) = serve(connected, state, Some(account)).await {
                    tracing::debug!(error = %e, "tepsi bağlantısı kapandı");
                }
            });
        }
    });
    Ok(())
}

async fn send(w: &mut (impl AsyncWriteExt + Unpin), msg: &Message) -> std::io::Result<()> {
    let mut line = serde_json::to_vec(msg).expect("mesaj serileştirilir");
    line.push(b'\n');
    w.write_all(&line).await
}

/// Kilitli bağlantının hesap açma girişi: kod ve son denemenin sonucu.
type AccountLogin = (Option<Login>, Option<String>);

/// SyncHUB'ın kapalı olduğu hesaptan gelen bağlantı. Düşürülünce yarım kalan giriş durdurulur.
struct Locked {
    account: String,
    login: watch::Sender<AccountLogin>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl Drop for Locked {
    fn drop(&mut self) {
        if let Some(t) = self.task.take() {
            t.abort();
        }
    }
}

impl Locked {
    fn status(&self, state: &IpcState) -> Status {
        let (giris, sorun) = self.login.borrow().clone();
        state.locked_status(giris, sorun)
    }

    /// Hesap açma girişini başlatır (sürmekte olan varsa bir şey yapmaz).
    fn start(&mut self, state: &Arc<IpcState>) {
        if self.task.as_ref().is_some_and(|t| !t.is_finished()) {
            return;
        }
        let (state, account, out) = (state.clone(), self.account.clone(), self.login.clone());
        self.task = Some(tokio::spawn(async move { open_account(&state, &account, &out).await }));
    }
}

/// Bu hesapta SyncHUB'ı açmak için CRM girişi. Giriş yapan bilgisayarın sahibiyse (sunucu denetler) hesap
/// eklenir ve yeni token'lar alınır; bağlantının açılması hesap listesinin değişmesiyle olur.
async fn open_account(state: &IpcState, account: &str, out: &watch::Sender<AccountLogin>) {
    let oidc = state.tokens.oidc();
    let auth = match oidc.start_device_flow().await {
        Ok(a) => a,
        Err(e) => {
            tracing::warn!(error = format!("{e:#}"), "hesap açma girişi başlatılamadı");
            out.send_replace((None, Some("Giriş başlatılamadı (CRM'e ulaşılamadı); biraz sonra yeniden dene.".into())));
            return;
        }
    };
    let adres = auth.verification_uri_complete.clone().unwrap_or_else(|| auth.verification_uri.clone());
    let bitis = chrono::Utc::now() + chrono::TimeDelta::seconds(i64::try_from(auth.expires_in).unwrap_or(600));
    out.send_replace((Some(Login { adres, kod: auth.user_code.clone(), bitis }), None));
    tracing::info!(hesap = account, "hesap açma giriş kodu tepsiye bildirildi");
    let tokens = match oidc.poll(&auth).await.and_then(|r| crate::oauth::to_tokens(r, None)) {
        Ok(t) => t,
        Err(e) => {
            tracing::info!(error = format!("{e:#}"), "hesap açma girişi yapılmadı");
            out.send_replace((None, Some("Giriş yapılmadı; yeniden denemek için menüden seç.".into())));
            return;
        }
    };
    let access = tokens.access_token.clone().unwrap_or_default();
    match state.sender.check_owner(&access).await {
        Ok(None) => {}
        Ok(Some(why)) => {
            tracing::warn!(hesap = account, neden = %why, "hesap açma girişini sunucu kabul etmedi");
            out.send_replace((None, Some(why)));
            return;
        }
        Err(e) => {
            tracing::warn!(error = format!("{e:#}"), "hesap açma girişi sunucuda denetlenemedi");
            out.send_replace((None, Some("Sunucuya ulaşılamadı, giriş denetlenemedi; bağlantı gelince yeniden dene.".into())));
            return;
        }
    }
    if let Err(e) = state.accounts.add(account) {
        tracing::error!(error = format!("{e:#}"), "hesap kaydedilemedi");
        out.send_replace((None, Some("Hesap kaydedilemedi; BT'ye haber ver.".into())));
        return;
    }
    // Giriş bilgisayarın sahibine ait: oturum da yenilenir (sona ermişse ayrıca yeniden giriş gerekmez).
    if let Err(e) = state.tokens.replace(tokens).await {
        tracing::warn!(error = format!("{e:#}"), "yeni token'lar kaydedilemedi");
    }
}

/// `Some` ise değişmesini, `None` ise sonsuza kadar bekler (select dalı için).
async fn changed<T>(rx: Option<&mut watch::Receiver<T>>) {
    if let Some(r) = rx
        && r.changed().await.is_ok()
    {
        return;
    }
    std::future::pending().await

}

async fn serve<S: AsyncRead + AsyncWrite + Send + 'static>(stream: S, state: Arc<IpcState>, account: Option<String>) -> anyhow::Result<()> {
    let (read, mut write) = tokio::io::split(stream);
    let mut lines = BufReader::new(read).lines();
    let mut notify = state.notify.subscribe();
    let (reply_tx, mut reply_rx) = mpsc::channel::<Message>(32);
    let mut uploads = HashMap::<u64, Upload>::new();
    let mut accounts = state.accounts.subscribe();
    let mut locked = account.filter(|a| !state.accounts.allows(a)).map(|account| {
        tracing::info!(hesap = %account, "SyncHUB bu hesapta kapalı; tepsi kilitli");
        Locked { account, login: watch::Sender::new((None, None)), task: None }
    });
    let mut login_rx = locked.as_ref().map(|l| l.login.subscribe());
    // Kilitli bağlantı boşta hesabına girmez: o hesabın tepsisi çalışanı "etkin" göstermesin.
    let mut conn = locked.is_none().then(|| Connection { idle: &state.idle, id: state.idle.connect() });

    let durum = |locked: &Option<Locked>| locked.as_ref().map_or_else(|| state.status(), |l| l.status(&state));
    send(&mut write, &Message::Durum(durum(&locked))).await?;
    // Devre dışı cihazda tepsi her bağlandığında (oturum açılışı, yeniden başlatma) kapanır.
    if let Some(kapat) = state.close_request() {
        send(&mut write, &kapat).await?;
    }
    loop {
        tokio::select! {
            line = lines.next_line() => {
                let Some(line) = line? else { return Ok(()) };
                if line.len() > MAX_LINE {
                    anyhow::bail!("mesaj çok uzun");
                }
                let req = match serde_json::from_str::<Request>(&line) {
                    Ok(req) => req,
                    Err(e) => {
                        send(&mut write, &Message::Hata { mesaj: format!("mesaj okunamadı: {e}") }).await?;
                        continue;
                    }
                };
                if let Some(l) = locked.as_mut() {
                    if let Some(msg) = locked_reply(req, l, &state) {
                        send(&mut write, &msg).await?;
                    }
                    continue;
                }
                let conn_id = conn.as_ref().map_or(u64::MAX, |c| c.id);
                match req {
                    Request::Ek { id, sorgu, dosya_adi, parca, son, veri } => {
                        if let Err(hata) = attachment_part(&mut uploads, &state, &reply_tx, id, sorgu, dosya_adi, parca, son, &veri) {
                            uploads.remove(&id);
                            tracing::warn!(hata, "ek parçası reddedildi");
                            let govde = serde_json::json!({ "hata": attachment_error_text(hata) });
                            let _ = reply_tx.send(Message::ApiYanit { id, durum: 400, govde }).await;
                        }
                    }
                    // Hesap zaten açık: güncel durum yeter.
                    Request::HesabiAc => send(&mut write, &Message::Durum(state.status())).await?,
                    req => handle(req, &state, conn_id, &reply_tx).await,
                }
            }
            Some(msg) = reply_rx.recv() => send(&mut write, &msg).await?,
            msg = notify.recv() => match msg {
                // Kilitli bağlantıya çalışanın durumu ve pencereleri gitmez; kapat talebi gider.
                Ok(Message::Durum(_)) if locked.is_some() => send(&mut write, &Message::Durum(durum(&locked))).await?,
                Ok(msg @ Message::Kapat { .. }) => send(&mut write, &msg).await?,
                Ok(_) if locked.is_some() => {}
                Ok(msg) => send(&mut write, &msg).await?,
                Err(broadcast::error::RecvError::Lagged(_)) => send(&mut write, &Message::Durum(durum(&locked))).await?,
                Err(broadcast::error::RecvError::Closed) => return Ok(()),
            },
            () = changed(login_rx.as_mut()) => send(&mut write, &Message::Durum(durum(&locked))).await?,
            () = changed(Some(&mut accounts)) => {
                if locked.as_ref().is_some_and(|l| state.accounts.allows(&l.account)) {
                    tracing::info!("hesap açıldı; tepsinin kilidi kalktı");
                    locked = None;
                    login_rx = None;
                    conn = Some(Connection { idle: &state.idle, id: state.idle.connect() });
                    send(&mut write, &Message::Durum(state.status())).await?;
                }
            }
        }
    }
}

/// Kilitli bağlantıya gelen istek: yalnızca merhaba ve hesap açma işlenir; sunucu çağrıları ve ekler
/// reddedilir, boşta bildirimleri yok sayılır.
fn locked_reply(req: Request, l: &mut Locked, state: &Arc<IpcState>) -> Option<Message> {
    let kapali = |id| Message::ApiYanit {
        id,
        durum: 403,
        govde: serde_json::json!({ "hata": "SyncHUB bu hesapta kapalı; tepsi menüsünden aç.", "kod": "HESAP_KAPALI" }),
    };
    match req {
        Request::Merhaba { surum } if surum != PROTOCOL_VERSION => {
            Some(Message::Hata { mesaj: format!("tepsi sürümü {surum}, ajan sürümü {PROTOCOL_VERSION}; tepsi güncellenmeli") })
        }
        Request::Merhaba { .. } => Some(Message::Durum(l.status(state))),
        Request::HesabiAc => {
            l.start(state);
            None
        }
        Request::Api { id, .. } => Some(kapali(id)),
        // Ekin yalnızca son parçasına yanıt verilir (istemci her ek için tek yanıt bekler).
        Request::Ek { id, son, .. } => son.then(|| kapali(id)),
        Request::Bosta { .. } | Request::Dondu { .. } | Request::Guncelle => None,
    }
}

/// Ek reddinin çalışana gösterilen metni. Parça, sıra ve sorgu hataları pencerenin kendi hatasıdır:
/// kişiye teknik ayrıntı değil ne yapacağı söylenir (ayrıntı ajan günlüğünde).
fn attachment_error_text(hata: &'static str) -> &'static str {
    match hata {
        "aynı anda en fazla iki dosya yüklenebilir" => "Aynı anda en fazla iki dosya yüklenebilir; biri bitince yeniden dene.",
        "dosya 25 MB'tan büyük olamaz" => "Dosya 25 MB'tan büyük olamaz; daha küçük bir dosya seç.",
        "geçersiz dosya adı" => "Dosya adı kullanılamıyor; dosyayı kısa bir adla yeniden adlandırıp dene.",
        _ => "Dosya gönderilemedi; pencereyi kapatıp yeniden dene.",
    }
}

/// Ek parçasını birleştirir; son parçada yüklemeyi başlatır. Hata metni tepsiye 400 olarak döner.
#[allow(clippy::too_many_arguments)]
fn attachment_part(
    uploads: &mut HashMap<u64, Upload>,
    state: &Arc<IpcState>,
    reply: &mpsc::Sender<Message>,
    id: u64,
    sorgu: String,
    dosya_adi: String,
    parca: u32,
    son: bool,
    veri: &str,
) -> Result<(), &'static str> {
    use base64::Engine;
    let chunk = base64::engine::general_purpose::STANDARD.decode(veri).map_err(|_| "ek parçası okunamadı")?;
    if chunk.len() > ATTACHMENT_CHUNK {
        return Err("ek parçası çok büyük");
    }
    if parca == 0 {
        if !attachment_query_allowed(&sorgu) {
            return Err("geçersiz ek sorgusu");
        }
        if dosya_adi.is_empty() || dosya_adi.len() > 255 || dosya_adi.contains(['/', '\\', '\0', '"']) {
            return Err("geçersiz dosya adı");
        }
        if uploads.len() >= MAX_UPLOADS {
            return Err("aynı anda en fazla iki dosya yüklenebilir");
        }
        uploads.insert(id, Upload { sorgu, dosya_adi, next: 0, data: Vec::new() });
    }
    let up = uploads.get_mut(&id).ok_or("ek parçası sırası bozuk")?;
    if up.next != parca {
        return Err("ek parçası sırası bozuk");
    }
    if up.data.len() + chunk.len() > ATTACHMENT_MAX {
        return Err("dosya 25 MB'tan büyük olamaz");
    }
    up.data.extend_from_slice(&chunk);
    up.next += 1;
    if son {
        let up = uploads.remove(&id).expect("ek var");
        let (state, reply) = (state.clone(), reply.clone());
        tokio::spawn(async move {
            let msg = match state.sender.upload(&up.sorgu, &up.dosya_adi, up.data).await {
                Ok((durum, govde)) => Message::ApiYanit { id, durum, govde },
                Err(e) => Message::ApiYanit { id, durum: 502, govde: error_body(&e) },
            };
            let _ = reply.send(msg).await;
        });
    }
    Ok(())
}

async fn handle(req: Request, state: &Arc<IpcState>, conn: u64, reply: &mpsc::Sender<Message>) {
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
            state.idle.set(conn, true);
            let _ = state.events.send(AgentEvent::at(EventType::IdleStart, son_girdi)).await;
        }
        Request::Dondu { zaman } => {
            state.idle.set(conn, false);
            let _ = state.events.send(AgentEvent::at(EventType::IdleEnd, zaman)).await;
        }
        Request::Guncelle => {
            tracing::info!("kişi şimdi güncellemek istedi");
            state.update.request_now();
        }
        Request::Ek { .. } | Request::HesabiAc => unreachable!("ek parçaları ve hesap açma bağlantı döngüsünde işlenir"),
        Request::Api { id, method, path, govde } => {
            if !api_path_allowed(&method, &path) {
                let _ = reply.send(Message::ApiYanit { id, durum: 403, govde: serde_json::json!({ "hata": "Bu yol tepsiden çağrılamaz" }) }).await;
                return;
            }
            // Tepsi ve pencerelerin hataları ajanın hata kaydına alınır; çevrimdışıyken de kaybolmaz.
            if path == "/agent/errors" {
                let kabul = accept_client_errors(govde.as_ref());
                let _ = reply
                    .send(Message::ApiYanit { id, durum: 200, govde: serde_json::json!({ "kabul": kabul, "atlanan": 0 }) })
                    .await;
                return;
            }
            // "Sorun bildir": tanılama bilgisini ajan ekler (tepsi günlüğü okuyamaz).
            let govde = if path == "/agent/feedback" {
                govde.map(|g| feedback_body(g, &state.status(), &crate::recent::snapshot(), &crate::recent::os_description()))
            } else {
                govde
            };
            // Sunucu çağrısı bağlantıyı bekletmesin: yanıt hazır olunca kanala yazılır.
            let (state, reply) = (state.clone(), reply.clone());
            tokio::spawn(async move {
                let msg = match state.sender.api(&method, &path, govde).await {
                    Ok((durum, govde)) => Message::ApiYanit { id, durum, govde },
                    Err(e) => Message::ApiYanit { id, durum: 502, govde: error_body(&e) },
                };
                // "Güne başla", günü kapatma ve sahiplik değişikliği toplama ve mesai pencerelerini
                // değiştirir: ayarlar hemen yenilenir ve yeni durum bütün tepsilere bildirilir.
                if matches!(&msg, Message::ApiYanit { durum: 200, .. }) && refreshes_settings(&path) {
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

#[cfg(test)]
mod tests {

    #[test]
    fn ek_reddi_teknik_ayrinti_gostermez() {
        assert_eq!(attachment_error_text("ek parçası sırası bozuk"), "Dosya gönderilemedi; pencereyi kapatıp yeniden dene.");
        assert_eq!(attachment_error_text("geçersiz ek sorgusu"), "Dosya gönderilemedi; pencereyi kapatıp yeniden dene.");
        assert_eq!(attachment_error_text("dosya 25 MB'tan büyük olamaz"), "Dosya 25 MB'tan büyük olamaz; daha küçük bir dosya seç.");
    }
    use super::*;

    fn durum() -> Status {
        Status {
            surum: PROTOCOL_VERSION,
            device_id: uuid::Uuid::nil(),
            sahiplik: "SIRKET".into(),
            toplaniyor: true,
            bosta_esigi_sn: 300,
            sunucuya_bagli: false,
            mesaide: false,
            sonraki_mesai: None,
            giris: None,
            sorun: None,
            saat_farki_sn: None,
            bekleyen: 0,
            hesap_kapali: false,
            guncelleme: None,
            sorun_turu: None,
        }
    }

    #[test]
    fn tepsi_hatalari_ajanin_kaydina_alinir() {
        let g = serde_json::json!({ "hatalar": [
            { "kaynak": "PENCERE", "duzey": "HATA", "bilesen": "plan", "mesaj": "TypeError: x", "zaman": "2026-12-05T09:00:00Z", "adet": 2,
              "ayrinti": { "yigin": "plan.html:12" } },
            { "kaynak": "AJAN", "duzey": "UYARI", "bilesen": "gtts_tray", "mesaj": "simge", "zaman": "2026-12-05T09:00:00Z", "adet": 1 },
            { "kaynak": "TEPSI", "duzey": "BILGI", "bilesen": "x", "mesaj": "y", "zaman": "2026-12-05T09:00:00Z", "adet": 1 },
            { "bozuk": true },
        ]});
        assert_eq!(accept_client_errors(Some(&g)), 2);
        assert_eq!(accept_client_errors(None), 0);
        let alinan: Vec<_> = std::iter::from_fn(|| Some(crate::ERRORS.take())).take_while(|l| !l.is_empty()).flatten().collect();
        let pencere = alinan.iter().find(|e| e.bilesen == "plan").expect("pencere hatası");
        assert_eq!((pencere.kaynak.as_str(), pencere.adet), ("PENCERE", 2));
        let tepsi = alinan.iter().find(|e| e.bilesen == "gtts_tray").expect("tepsi hatası");
        assert_eq!(tepsi.kaynak, "TEPSI", "tepsi AJAN adına yazamaz");
    }

    #[test]
    fn bosta_durumu_baglanti_basina() {
        let idle = Idle::default();
        assert!(!idle.is_idle(), "bağlı tepsi yokken boşta sayılmaz");
        let a = idle.connect();
        let b = idle.connect();
        idle.set(a, true);
        assert!(!idle.is_idle(), "bir tepside etkinse kullanıcı etkin");
        idle.set(b, true);
        assert!(idle.is_idle());
        // Tepsilerden biri kapanınca (oturum kapandı) kalan tepsinin durumu geçerli; hepsi kapanınca boşta değil.
        idle.disconnect(a);
        assert!(idle.is_idle());
        idle.disconnect(b);
        assert!(!idle.is_idle());
    }

    #[test]
    fn pencereye_donen_hata_kodlu() {
        let g = error_body(&SendError::Other(anyhow::anyhow!("sunucuya ulaşılamadı: dns")));
        assert_eq!(g["kod"], "CEVRIMDISI");
        assert!(g["ayrinti"].as_str().unwrap().contains("dns"));
        assert_eq!(error_body(&SendError::Token(TokenError::SessionEnded))["kod"], "OTURUM_BITTI");
        assert_eq!(error_body(&SendError::Departed("x".into()))["kod"], "CALISAN_KAYDI_KAPALI");
    }

    #[test]
    fn ayarlari_yenileyen_cagrilar() {
        assert!(refreshes_settings("/agent/device/ownership"));
        assert!(refreshes_settings("/agent/day/bugun/start"));
        assert!(refreshes_settings("/agent/day/bugun/pause"));
        assert!(refreshes_settings("/agent/day/2026-12-05/close"));
        assert!(!refreshes_settings("/agent/day/bugun/plan"));
        assert!(!refreshes_settings("/agent/tasks"));
    }

    #[test]
    fn sorun_bildirimine_tanilama_eklenir() {
        let g = serde_json::json!({ "aciklama": "simge gri", "tanilama_ekle": true, "tanilama": { "ekran": "1920x1080", "surum": "sahte" } });
        let g = feedback_body(g, &durum(), &["WARN gönderim başarısız".into()], "Windows 11 Pro 24H2 (26100)");
        assert!(g.get("tanilama_ekle").is_none());
        let t = &g["tanilama"];
        assert_eq!(t["ekran"], "1920x1080");
        assert_eq!(t["surum"], crate::update::VERSION, "pencere ajanın alanlarını değiştiremez");
        assert_eq!(t["isletim_sistemi"], "Windows 11 Pro 24H2 (26100)");
        assert_eq!(t["sahiplik"], "SIRKET");
        assert_eq!(t["sunucuya_bagli"], false);
        assert_eq!(t["son_uyarilar"][0], "WARN gönderim başarısız");
    }

    #[test]
    fn tanilama_istenmezse_hic_gonderilmez() {
        let g = serde_json::json!({ "aciklama": "simge gri", "tanilama_ekle": false, "tanilama": { "ekran": "1920x1080" } });
        let g = feedback_body(g, &durum(), &["WARN x".into()], "Linux");
        assert_eq!(g, serde_json::json!({ "aciklama": "simge gri" }));
    }
}
