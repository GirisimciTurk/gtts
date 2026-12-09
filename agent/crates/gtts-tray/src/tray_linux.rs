//! Linux tepsi simgesi: StatusNotifierItem (KDE, COSMIC, GNOME'da AppIndicator eklentisiyle).
//! GTK ya da web motoru yüklemez; D-Bus üzerinden simge ve menü yayımlar. Simge, ipucu ve menü yalnızca
//! çizilen metin değişince yenilenir.
//!
//! Tepsi alanı (StatusNotifierWatcher) açılışta yoksa (masaüstü henüz hazır değil) simge, alan gelince
//! belirir; 30 sn sonra hâlâ yoksa kişiye simgenin görünmediği ve ana pencerenin nasıl açılacağı
//! (`gtts-tray --durum`) bildirilir.
//!
//! Masaüstü bildirimleri (org.freedesktop.Notifications) tıklanabilir: tıklanınca bildirimin eylemi yapılır
//! (ör. ana pencere ilgili sekmede açılır). Tıklama sinyali bildirimi gönderen bağlantıya gelir; bu yüzden
//! bütün bildirimler tek bağlantıdan gönderilir.

use std::{
    collections::{HashMap, VecDeque},
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use ksni::{Icon, MenuItem, OfflineReason, ToolTip, menu::StandardItem};
use tokio::sync::mpsc;
use zbus::{export::futures_core::Stream, proxy::SignalStream, zvariant::Value};

use crate::{
    TrayCommand,
    ui_common::{ICON_SIZES, MenuEntry, Rendered, View, command, logo_rgba, render, tr},
};

/// Tepsi alanı bu sürede gelmezse kişiye bildirilir.
const SNI_WAIT: Duration = Duration::from_secs(30);
/// Tıklama eylemi saklanan en fazla bildirim (kapanma sinyali gelmezse liste büyümesin).
const CLICKS_MAX: usize = 32;
/// Bildirim sunucusunun yanıtı en fazla bu kadar beklenir.
const NOTIFY_TIMEOUT: Duration = Duration::from_secs(10);

pub struct GttsTray {
    rendered: Rendered,
    cmd: mpsc::UnboundedSender<TrayCommand>,
    /// Tepsi alanı var mı (simge görünüyor mu).
    online: Arc<AtomicBool>,
}

/// Tepsi tutamağı (platformdan bağımsız arayüz; bkz. `tray_windows::Tray`). Simge gösterilemese de
/// bildirimler için vardır.
#[derive(Clone)]
pub struct Tray {
    handle: Option<ksni::Handle<GttsTray>>,
    notifier: Option<Arc<Notifier>>,
    last: Arc<Mutex<Rendered>>,
}

impl Tray {
    /// Görünümü çizer; görünen metin değişmediyse simgeye dokunulmaz.
    pub async fn set_view(&self, view: View) {
        let r = render(&view);
        {
            let mut last = self.last.lock().expect("kilit");
            if *last == r {
                return;
            }
            *last = r.clone();
        }
        if let Some(h) = &self.handle {
            h.update(move |t: &mut GttsTray| t.rendered = r).await;
        }
    }
}

type Clicks = Arc<Mutex<VecDeque<(u32, TrayCommand)>>>;

/// Masaüstü bildirimleri (tek bağlantı) ve tıklanınca yapılacaklar.
pub struct Notifier {
    proxy: zbus::Proxy<'static>,
    /// Bildirim sunucusu gövdede biçimlendirme (HTML benzeri) yorumluyor mu: öyleyse metin kaçışlanır.
    markup: bool,
    clicks: Clicks,
}

impl Notifier {
    async fn connect(cmd: mpsc::UnboundedSender<TrayCommand>) -> zbus::Result<Arc<Self>> {
        let conn = zbus::Connection::session().await?;
        let proxy = zbus::proxy::Builder::<zbus::Proxy>::new(&conn)
            .destination("org.freedesktop.Notifications")?
            .path("/org/freedesktop/Notifications")?
            .interface("org.freedesktop.Notifications")?
            .cache_properties(zbus::proxy::CacheProperties::No)
            .build()
            .await?;
        let caps: Vec<String> = proxy.call("GetCapabilities", &()).await.unwrap_or_default();
        let invoked = proxy.receive_signal("ActionInvoked").await?;
        let closed = proxy.receive_signal("NotificationClosed").await?;
        let clicks = Clicks::default();
        tokio::spawn(listen(invoked, closed, clicks.clone(), cmd));
        Ok(Arc::new(Self { proxy, markup: caps.iter().any(|c| c == "body-markup"), clicks }))
    }

    async fn show(&self, baslik: &str, govde: &str, click: Option<TrayCommand>) -> zbus::Result<()> {
        let govde = if self.markup { escape_markup(govde) } else { govde.to_owned() };
        // "default": bildirimin kendisine tıklama.
        let actions: Vec<&str> = if click.is_some() { vec!["default", tr("Aç")] } else { Vec::new() };
        let hints: HashMap<&str, Value<'_>> = HashMap::new();
        let id: u32 = self.proxy.call("Notify", &("SyncHUB", 0u32, "dialog-information", baslik, govde.as_str(), actions, hints, -1i32)).await?;
        if let Some(c) = click {
            let mut clicks = self.clicks.lock().expect("kilit");
            if clicks.len() >= CLICKS_MAX {
                clicks.pop_front();
            }
            clicks.push_back((id, c));
        }
        Ok(())
    }
}

/// Bildirim sunucusunun biçimlendirme imleri düz metin olarak görünsün.
fn escape_markup(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

async fn next<S: Stream + ?Sized>(mut s: Pin<&mut S>) -> Option<S::Item> {
    std::future::poll_fn(|cx| s.as_mut().poll_next(cx)).await
}

fn take(clicks: &Clicks, id: u32) -> Option<TrayCommand> {
    let mut clicks = clicks.lock().expect("kilit");
    let i = clicks.iter().position(|(n, _)| *n == id)?;
    clicks.remove(i).map(|(_, c)| c)
}

/// Bildirime tıklanınca (ActionInvoked "default") eylemi verir; kapanan bildirimin eylemi unutulur.
async fn listen(invoked: SignalStream<'static>, closed: SignalStream<'static>, clicks: Clicks, cmd: mpsc::UnboundedSender<TrayCommand>) {
    let (mut invoked, mut closed) = (Box::pin(invoked), Box::pin(closed));
    loop {
        tokio::select! {
            m = next(invoked.as_mut()) => {
                let Some(m) = m else { return };
                let Ok((id, eylem)) = m.body().deserialize::<(u32, String)>() else { continue };
                if eylem == "default"
                    && let Some(c) = take(&clicks, id)
                {
                    let _ = cmd.send(c);
                }
            }
            m = next(closed.as_mut()) => {
                let Some(m) = m else { return };
                if let Ok((id, _neden)) = m.body().deserialize::<(u32, u32)>() {
                    take(&clicks, id);
                }
            }
        }
    }
}

/// Masaüstü bildirimi (org.freedesktop.Notifications; tepsi simgesi olmasa da çalışır). `click` verilirse
/// bildirime tıklanınca o komut verilir.
pub async fn notify(tray: Option<&Tray>, baslik: &str, govde: &str, click: Option<TrayCommand>) {
    let show = async {
        match tray.and_then(|t| t.notifier.as_ref()) {
            Some(n) => n.show(baslik, govde, click).await,
            None => notify_plain(baslik, govde).await,
        }
    };
    // Yanıt vermeyen bildirim sunucusu çağıranı (ör. durum izleyicisini) bekletmesin.
    match tokio::time::timeout(NOTIFY_TIMEOUT, show).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => tracing::warn!(error = %e, baslik, "masaüstü bildirimi gösterilemedi"),
        Err(_) => tracing::warn!(baslik, "masaüstü bildirimi gösterilemedi (bildirim sunucusu yanıt vermedi)"),
    }
}

/// Yeniden giriş tamamlandı. Linux'ta bildirim sunucusu bildirimi kendi süresi dolunca kaldırır.
pub async fn relogin_done(_: Option<&Tray>) {}

/// Ortak bağlantı kurulamadıysa: tek seferlik bağlantıyla, tıklanamayan bildirim.
async fn notify_plain(baslik: &str, govde: &str) -> zbus::Result<()> {
    let conn = zbus::Connection::session().await?;
    let hints: HashMap<&str, Value<'_>> = HashMap::new();
    conn.call_method(
        Some("org.freedesktop.Notifications"),
        "/org/freedesktop/Notifications",
        Some("org.freedesktop.Notifications"),
        "Notify",
        &("SyncHUB", 0u32, "dialog-information", baslik, govde, Vec::<&str>::new(), hints, -1i32),
    )
    .await?;
    Ok(())
}

/// Adresi varsayılan tarayıcıda açar (yalnızca web adresi).
pub fn open_url(adres: &str) {
    if !(adres.starts_with("https://") || adres.starts_with("http://localhost")) {
        tracing::warn!("web adresi olmayan adres açılmadı");
        return;
    }
    // Tarayıcı tepsiden bağımsız yaşar (tepsi kapanınca kapanmaz); xdg-open hemen döner.
    match std::process::Command::new("xdg-open").arg(adres).stdin(std::process::Stdio::null()).spawn() {
        Ok(mut child) => {
            std::thread::spawn(move || child.wait());
        }
        Err(e) => tracing::warn!(error = %e, "sayfa tarayıcıda açılamadı (xdg-open)"),
    }
}

/// Linux'ta pencereler odağı kendileri ister; tepsinin izin vermesi gerekmez.
pub fn allow_foreground(_pid: u32) {}

/// Linux'ta bilgisayar kaydı tepsiden yapılmaz (kurulumda BT yapar).
pub fn registration_pending() -> bool {
    false
}

pub async fn spawn(cmd: mpsc::UnboundedSender<TrayCommand>) -> Option<Tray> {
    use ksni::TrayMethods;
    let notifier = match Notifier::connect(cmd.clone()).await {
        Ok(n) => Some(n),
        Err(e) => {
            tracing::warn!(error = %e, "bildirim sunucusuna bağlanılamadı; bildirimler tıklanamaz");
            None
        }
    };
    let online = Arc::new(AtomicBool::new(true));
    let rendered = render(&View::default());
    let gtts = GttsTray { rendered: rendered.clone(), cmd, online: online.clone() };
    // Tepsi alanı henüz yoksa (oturum yeni açılıyor ya da masaüstünde hiç yok) hata sayılmaz: simge alan
    // gelince belirir.
    let handle = match gtts.assume_sni_available(true).spawn().await {
        Ok(h) => Some(h),
        Err(e) => {
            tracing::warn!(error = %e, "tepsi simgesi gösterilemedi; boşta algılama çalışmaya devam ediyor");
            None
        }
    };
    let tray = Tray { handle, notifier, last: Arc::new(Mutex::new(rendered)) };
    if tray.handle.is_some() {
        let t = tray.clone();
        tokio::spawn(async move {
            tokio::time::sleep(SNI_WAIT).await;
            if !online.load(Ordering::SeqCst) {
                tracing::warn!("tepsi alanı (StatusNotifierWatcher) yok; simge görünmüyor");
                notify(
                    Some(&t),
                    tr("SyncHUB çalışıyor ama simgesi görünmüyor"),
                    tr("Bu masaüstünde tepsi alanı yok (GNOME'da AppIndicator eklentisi gerekir); SyncHUB arka planda çalışmaya devam ediyor. Ana pencere için: gtts-tray --durum"),
                    Some(TrayCommand::Panel(None)),
                )
                .await;
            }
        });
    }
    (tray.handle.is_some() || tray.notifier.is_some()).then_some(tray)
}

/// ksni ARGB32 (ağ bayt sırası) ister; ortak RGBA simgeden çevrilir.
fn logo_icon(size: u32, active: bool) -> Icon {
    let rgba = logo_rgba(size, active);
    let data = rgba.as_chunks::<4>().0.iter().flat_map(|&[r, g, b, a]| [a, r, g, b]).collect();
    Icon { width: size as i32, height: size as i32, data }
}

/// Menü metni: dbusmenu'de "_" kısayol imidir (bir "_" göstermek için "__").
fn menu_label(s: &str) -> String {
    s.replace('_', "__")
}

impl ksni::Tray for GttsTray {
    fn id(&self) -> String {
        "gtts".into()
    }

    fn title(&self) -> String {
        "SyncHUB".into()
    }

    fn icon_pixmap(&self) -> Vec<Icon> {
        ICON_SIZES.into_iter().map(|n| logo_icon(n, self.rendered.renkli)).collect()
    }

    /// Simgeye sol tık: "Bugünüm" paneli (menü sağ tıkla açılır).
    fn activate(&mut self, _x: i32, _y: i32) {
        let _ = self.cmd.send(TrayCommand::Panel(None));
    }

    fn tool_tip(&self) -> ToolTip {
        ToolTip {
            title: self.rendered.baslik.clone(),
            description: self.rendered.ayrinti.as_deref().map(escape_markup).unwrap_or_default(),
            ..Default::default()
        }
    }

    fn menu(&self) -> Vec<MenuItem<Self>> {
        self.rendered
            .menu
            .iter()
            .map(|e| match e {
                MenuEntry::Separator => MenuItem::Separator,
                MenuEntry::Item { id, label, enabled } => {
                    let id = *id;
                    StandardItem {
                        label: menu_label(label),
                        enabled: *enabled,
                        activate: Box::new(move |t: &mut Self| {
                            if let Some(c) = command(id) {
                                let _ = t.cmd.send(c);
                            }
                        }),
                        ..Default::default()
                    }
                    .into()
                }
            })
            .collect()
    }

    /// Menü açılıyor: yoklamalar hemen yapılsın (açık toplantı, dil).
    fn menu_about_to_show(&mut self) {
        let _ = self.cmd.send(TrayCommand::Refresh);
    }

    fn watcher_online(&self) {
        tracing::info!("tepsi alanı geldi; simge gösteriliyor");
        self.online.store(true, Ordering::SeqCst);
    }

    fn watcher_offline(&self, reason: OfflineReason) -> bool {
        tracing::info!(?reason, "tepsi alanı yok; gelince simge gösterilecek");
        self.online.store(false, Ordering::SeqCst);
        // Tepsi hizmeti sürer: alan sonradan gelebilir (kabuk yeniden başlatıldı, eklenti açıldı).
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metin_kacisi() {
        assert_eq!(escape_markup("a < b & c > d"), "a &lt; b &amp; c &gt; d");
        assert_eq!(menu_label("token_x"), "token__x");
    }

    #[test]
    fn tiklama_eylemi_bir_kez() {
        let clicks = Clicks::default();
        clicks.lock().unwrap().push_back((7, TrayCommand::Panel(Some("izinler"))));
        assert!(matches!(take(&clicks, 7), Some(TrayCommand::Panel(Some("izinler")))));
        assert!(take(&clicks, 7).is_none());
    }
}
