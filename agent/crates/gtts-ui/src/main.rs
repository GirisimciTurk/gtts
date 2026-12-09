//! SyncHUB ajanı — pencere süreci. Tepsi uygulaması bir pencere gerektiğinde bu süreci başlatır
//! (`gtts-ui <pencere> [json-veri]`); pencere kapanınca süreç biter. Böylece web motoru
//! (WebKitGTK/WebView2) yalnızca pencere açıkken bellekte durur; bekleme halinde iki süreç toplamı
//! 60 MB sınırının altında kalır (şartname v2 → Aşamalar → 1. aşama kabul kriterleri).
//!
//! Pencereler sunucuya doğrudan bağlanmaz: `api` komutu ajan servisi (sistem süreci) üzerinden,
//! izinli yollarla çağırır.
//!
//! Tepsi açık pencereye standart girdiden komut verir (satır başına bir): `odaklan` pencereyi öne
//! getirir (aynı pencere yeniden istendi), `sekme <ad>` ana pencerede o sekmeye geçer.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use gtts_agent_core::client::{self, AgentClient};
use serde_json::Value;
use tauri::{LogicalSize, Manager, State, Theme, WebviewUrl, WebviewWindow, WebviewWindowBuilder, webview::PageLoadEvent, window::Color};
use tokio::sync::OnceCell;

/// Açılabilecek pencereler: (ad, başlık, genişlik, yükseklik). Boyut istenen ilk boyuttur; ekranın
/// çalışma alanına sığmazsa küçültülür (1366×768 dizüstünde %125–150 ölçekte bile tamamı görünsün).
const WINDOWS: &[(&str, &str, f64, f64)] = &[
    ("durum", "SyncHUB", 720.0, 720.0),
    ("hakkinda", "SyncHUB hakkında", 520.0, 230.0),
    ("hosgeldin", "SyncHUB'a hoş geldin", 600.0, 560.0),
    ("hesap", "SyncHUB — Hesabım", 560.0, 660.0),
    ("sorun", "SyncHUB — Sorun bildir", 480.0, 470.0),
    ("mola", "SyncHUB — Bilgisayardan uzaktaydın", 420.0, 430.0),
    ("plan", "SyncHUB — Sabah planı", 500.0, 640.0),
    ("rapor", "SyncHUB — Akşam raporu", 580.0, 700.0),
    ("saha", "SyncHUB — Saha bildirimi", 480.0, 620.0),
    ("izin", "SyncHUB — İzin talebi", 500.0, 640.0),
    ("toplanti", "SyncHUB — Toplantıya giriyorum", 440.0, 560.0),
    ("oneri", "SyncHUB — Toplantı önerileri", 460.0, 440.0),
];

/// "Ertele" ile kapanışın çıkış kodu; tepsi sabah planını 30 dk sonra yeniden açar.
const EXIT_POSTPONE: i32 = 10;

/// Pencerenin küçültülebileceği en küçük boyut (mantıksal piksel; istenen boyut daha küçükse o).
/// Sayfalar kaydırılabilir: küçük pencerede içerik kaybolmaz.
const MIN_SIZE: (f64, f64) = (360.0, 240.0);
/// İlk boyut çalışma alanına sığdırılırken bırakılan toplam pay (genişlik, yükseklik; mantıksal piksel).
/// Windows'ta başlık çubuğu hesaba katılır; Linux'ta katılmaz, yükseklik payı başlığı da karşılar.
const EDGE_MARGIN: (f64, f64) = if cfg!(windows) { (32.0, 32.0) } else { (32.0, 80.0) };

struct UiState {
    /// Pencereye özel veri (tepsinin komut satırında verdiği JSON); tepsi sekme isterse güncellenir.
    data: Mutex<Value>,
    /// Sayfa veriyi okudu mu: okuduysa sonraki sekme isteği sayfada sekmeye tıklanarak yapılır.
    data_read: AtomicBool,
    client: OnceCell<Arc<AgentClient>>,
}

#[derive(serde::Serialize)]
struct ApiResult {
    durum: u16,
    govde: Value,
}

#[tauri::command]
fn pencere_verisi(state: State<'_, UiState>) -> Value {
    state.data_read.store(true, Ordering::SeqCst);
    state.data.lock().expect("kilit").clone()
}

/// Ajan servisine bağlanır; bağlantı yeni kurulduysa ilk durum mesajını bekler (en fazla 5 sn).
async fn connected(state: &UiState) -> &Arc<AgentClient> {
    let client = state.client.get_or_init(|| async { AgentClient::spawn(client::socket_path()) }).await;
    let mut status = client.status.clone();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), status.wait_for(Option::is_some)).await;
    client
}

/// Ajan servisinin durumu (kayıt yapılıyor mu, sunucuya bağlı mı, sahiplik); servis yoksa null.
#[tauri::command]
async fn ajan_durumu(state: State<'_, UiState>) -> Result<Value, String> {
    let client = connected(&state).await;
    let status = client.status.borrow().clone();
    serde_json::to_value(status).map_err(|e| e.to_string())
}

#[tauri::command]
async fn api(state: State<'_, UiState>, method: String, path: String, govde: Option<Value>) -> Result<ApiResult, String> {
    let client = connected(&state).await;
    let (durum, govde) = client.api(&method, &path, govde).await.map_err(|e| e.to_string())?;
    Ok(ApiResult { durum, govde })
}

/// Ek yükleme: gövde ham dosya baytları; `x-sorgu` bağlı kayıt (ör. `kayit_turu=SAHA&kayit_id=…`),
/// `x-dosya-adi` URL kodlu dosya adı. Dosya ajan servisine parçalar halinde verilir, ajan yükler.
#[tauri::command]
async fn ek_yukle(state: State<'_, UiState>, request: tauri::ipc::Request<'_>) -> Result<ApiResult, String> {
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("dosya içeriği ham bayt olarak gönderilmeli".into());
    };
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_owned);
    let sorgu = header("x-sorgu").ok_or("x-sorgu eksik")?;
    let ad = header("x-dosya-adi").ok_or("x-dosya-adi eksik")?;
    let ad = percent_encoding::percent_decode_str(&ad).decode_utf8().map_err(|e| e.to_string())?.into_owned();
    let client = connected(&state).await;
    let (durum, govde) = client.upload(&sorgu, &ad, data).await.map_err(|e| e.to_string())?;
    Ok(ApiResult { durum, govde })
}

#[derive(serde::Serialize, Default)]
struct Arayuz {
    ad: String,
    mac: Option<String>,
    adresler: Vec<String>,
    /// İnternete (varsayılan yola) bu bağdaştırıcıdan çıkılıyor.
    kullanilan: bool,
}

#[derive(serde::Serialize)]
struct YerelBilgiler {
    bilgisayar_adi: String,
    /// SyncHUB'ın bu bilgisayardaki sürümü (ajan, tepsi ve pencereler aynı paketten).
    surum: &'static str,
    arayuzler: Vec<Arayuz>,
}

/// Sanal bağdaştırıcı ad önekleri (Docker, sanal makine, konteyner ağları): kişiye bir şey söylemez,
/// listeyi kalabalıklaştırır. VPN (tun, wg) gösterilir. İnternete çıkılan bağdaştırıcı hiç elenmez.
const SANAL_ONEKLER: &[&str] =
    &["docker", "br-", "veth", "virbr", "vboxnet", "vmnet", "podman", "cni", "flannel", "cali", "kube", "lxc", "lxd", "vethernet", "vmware", "virtualbox"];

/// İnternete çıkılan yerel IP: UDP soketi ağ dışı bir belge adresine (192.0.2.1, RFC 5737) "bağlanır";
/// bu yalnızca yönlendirme tablosuna bakar, paket gönderilmez. Varsayılan yol yoksa None.
fn cikis_ip() -> Option<std::net::IpAddr> {
    let s = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("192.0.2.1:9").ok()?;
    Some(s.local_addr().ok()?.ip())
}

/// Bilgisayarın adı ve ağ bağdaştırıcıları (ad, MAC, IP). Yalnızca "Hesabım" penceresinde gösterilir,
/// sunucuya gönderilmez. Döngü (loopback) adresleri, yalnızca bağlantı yerel adresi (169.254.x.x, fe80::)
/// olan ve sanal bağdaştırıcılar atlanır; internete çıkılan önce gelir, sonra IPv4'ü olanlar.
#[tauri::command]
fn yerel_bilgiler() -> Result<YerelBilgiler, String> {
    use network_interface::{NetworkInterface, NetworkInterfaceConfig};
    use std::net::IpAddr;
    let yerel = |ip: &IpAddr| match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_link_local() || v4.is_unspecified(),
        IpAddr::V6(v6) => v6.is_loopback() || v6.is_unicast_link_local() || v6.is_unspecified(),
    };
    let cikis = cikis_ip().map(|ip| ip.to_string());
    // Bazı sistemler bir bağdaştırıcıyı adres ailesi başına ayrı satırda verir: ada göre birleştirilir.
    let mut hepsi = std::collections::BTreeMap::<String, Arayuz>::new();
    for ni in NetworkInterface::show().map_err(|e| e.to_string())? {
        let a = hepsi.entry(ni.name.clone()).or_insert_with(|| Arayuz { ad: ni.name.clone(), ..Default::default() });
        if a.mac.is_none() {
            a.mac = ni.mac_addr.filter(|m| !m.is_empty() && m != "00:00:00:00:00:00").map(|m| m.to_lowercase());
        }
        for addr in ni.addr {
            let ip = addr.ip();
            if !yerel(&ip) && !a.adresler.contains(&ip.to_string()) {
                a.adresler.push(ip.to_string());
            }
        }
    }
    let mut arayuzler: Vec<Arayuz> = hepsi
        .into_values()
        .filter(|a| !a.adresler.is_empty())
        .map(|mut a| {
            a.kullanilan = cikis.as_ref().is_some_and(|ip| a.adresler.contains(ip));
            a.adresler.sort_by_key(|ip| ip.contains(':'));
            a
        })
        .filter(|a| a.kullanilan || !SANAL_ONEKLER.iter().any(|p| a.ad.to_lowercase().starts_with(p)))
        .collect();
    arayuzler.sort_by_key(|a| (!a.kullanilan, a.adresler.iter().all(|ip| ip.contains(':')), a.ad.clone()));
    Ok(YerelBilgiler {
        bilgisayar_adi: gethostname::gethostname().to_string_lossy().into_owned(),
        surum: env!("CARGO_PKG_VERSION"),
        arayuzler,
    })
}

/// Pencere başlığı (Ayarlar'daki dile çevrilmiş başlık; sayfa yüklenince ortak.js verir).
#[tauri::command]
fn baslik(window: WebviewWindow, metin: String) {
    let _ = window.set_title(&metin.chars().take(100).collect::<String>());
}

#[tauri::command]
fn kapat(window: WebviewWindow) {
    let _ = window.close();
}

#[tauri::command]
fn ertele(app: tauri::AppHandle) {
    app.exit(EXIT_POSTPONE);
}

/// Pencerenin sonucunu tepsiye verir (standart çıktıya tek satır JSON) ve kapanır.
#[tauri::command]
fn sonuc(app: tauri::AppHandle, veri: Value) {
    println!("{veri}");
    app.exit(0);
}

/// Tepsinin standart girdiden verdiği komut.
#[derive(Debug, PartialEq)]
enum Command<'a> {
    /// Aynı pencere yeniden istendi: öne getir.
    Focus,
    /// Ana pencerede bu sekmeye geç (ad yalnızca küçük harf, `-` ve `_`).
    Tab(&'a str),
}

fn parse_command(line: &str) -> Option<Command<'_>> {
    let line = line.trim();
    if line == "odaklan" {
        return Some(Command::Focus);
    }
    let ad = line.strip_prefix("sekme ")?.trim();
    let valid = !ad.is_empty() && ad.len() <= 32 && ad.bytes().all(|b| b.is_ascii_lowercase() || b == b'-' || b == b'_');
    valid.then_some(Command::Tab(ad))
}

/// Sekmeye geçen betik: sayfadaki sekme düğmesine tıklar (kullanıcı tıklamış gibi; sekmenin verisi yüklenir).
/// `ad` yalnızca `[a-z_-]` olabilir (parse_command denetler).
fn tab_script(ad: &str) -> String {
    format!(r#"document.querySelector('[data-sekme="{ad}"]')?.click()"#)
}

/// Pencere ilk kez gösterildi mi (sayfa yüklenince ya da en geç 2 sn sonra; yeniden yüklemede tekrarlanmaz).
static SHOWN: AtomicBool = AtomicBool::new(false);
/// Pencere henüz gösterilmeden odak istendi: gösterilince öne gelir.
static FOCUS_PENDING: AtomicBool = AtomicBool::new(false);

/// Pencereyi ilk kez gösterir; `focus` ise ya da bu arada istendiyse öne getirir.
fn show_first(w: &WebviewWindow, focus: bool) {
    if SHOWN.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = w.show();
    if focus || FOCUS_PENDING.load(Ordering::SeqCst) {
        bring_to_front(w);
    }
}

/// Pencereyi öne getirir ve klavye odağını sayfaya verir (Esc ve kısayollar hemen çalışsın).
/// Windows'ta odağı alabilmesi için tepsi bu sürece ön plan iznini verir (AllowSetForegroundWindow).
fn bring_to_front(w: &WebviewWindow) {
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
    let webview: &tauri::Webview = w.as_ref();
    let _ = webview.set_focus();
}

/// Tepsinin komutlarını standart girdiden okur. Girdi kapanınca (tepsi çıktı ya da elle başlatıldı)
/// okuma biter, pencere açık kalır.
fn listen_commands(w: WebviewWindow) {
    std::thread::spawn(move || {
        for line in std::io::stdin().lines() {
            let Ok(line) = line else { break };
            match parse_command(&line) {
                Some(Command::Focus) => {
                    if SHOWN.load(Ordering::SeqCst) {
                        bring_to_front(&w);
                    } else {
                        FOCUS_PENDING.store(true, Ordering::SeqCst);
                    }
                }
                Some(Command::Tab(ad)) => {
                    // Sayfa veriyi henüz okumadıysa o sekmede açılır; okuduysa sekmeye tıklanır.
                    let state = w.state::<UiState>();
                    {
                        let mut data = state.data.lock().expect("kilit");
                        if data.is_null() {
                            *data = Value::Object(serde_json::Map::new());
                        }
                        if let Some(o) = data.as_object_mut() {
                            o.insert("sekme".into(), Value::from(ad));
                        }
                    }
                    if state.data_read.load(Ordering::SeqCst) {
                        let _ = w.eval(tab_script(ad));
                    }
                }
                None => eprintln!("bilinmeyen komut: {line}"),
            }
        }
    });
}

/// İmlecin bulunduğu ekranın çalışma alanı ortası (mantıksal): pencere tıklanan (tepsi, menü) ekranda açılır.
/// Okunamazsa (Wayland) None; birincil ekran kullanılır.
fn cursor_screen_center(app: &tauri::App) -> Option<(f64, f64)> {
    let imlec = app.cursor_position().ok()?;
    let ekran = app.monitor_from_point(imlec.x, imlec.y).ok()??;
    let (alan, olcek) = (ekran.work_area(), ekran.scale_factor());
    let x = (f64::from(alan.position.x) + f64::from(alan.size.width) / 2.0) / olcek;
    let y = (f64::from(alan.position.y) + f64::from(alan.size.height) / 2.0) / olcek;
    Some((x, y))
}

fn main() {
    // WebKitGTK'nin DMA-BUF çizim yolu bazı Wayland bileşiklerinde (ör. COSMIC, AMD + NVIDIA) beyaz açılış
    // ekranı ve yavaş tepki veriyor; paylaşılan bellek yolu bu küçük pencereler için yeterli ve akıcı.
    // Kullanıcı ortamda ayarladıysa ona dokunulmaz.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        // SAFETY: iş parçacıkları başlamadan, main'in ilk satırında.
        unsafe { std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1") };
    }
    let mut args = std::env::args().skip(1);
    let name = args.next().unwrap_or_else(|| "hakkinda".into());
    let data = args.next().map_or(Value::Null, |a| serde_json::from_str(&a).unwrap_or(Value::Null));
    let Some(&(id, title, width, height)) = WINDOWS.iter().find(|w| w.0 == name) else {
        eprintln!("bilinmeyen pencere: {name}");
        std::process::exit(2);
    };
    // Tepsi kendiliğinden açtığı ve kişinin o an beklemediği pencerede (toplantı önerisi) odağı almaz:
    // yazmakta olduğu pencereden tuşlar kaçmasın.
    let focus = std::env::var_os("GTTS_ODAK").is_none_or(|v| v != "0");

    tauri::Builder::default()
        .manage(UiState { data: Mutex::new(data), data_read: AtomicBool::new(false), client: OnceCell::new() })
        .invoke_handler(tauri::generate_handler![yerel_bilgiler, ajan_durumu, baslik, ek_yukle, pencere_verisi, api, kapat, ertele, sonuc])
        .setup(move |app| {
            // Pencere sayfa yüklenene kadar gizli kalır: boş (beyaz) kare görünmez, ilk görünen kare
            // açılış ekranıdır (logo; veri gelince sayfa). Yükleme olayı gelmezse en geç 2 sn'de görünür.
            // Bütün pencereler boyutlandırılabilir; ilk boyut imlecin bulunduğu ekranın çalışma alanına
            // (görev çubuğu hariç) sığdırılıp ortalanır. Yalnızca mola penceresi her zaman üstte: dönüşte
            // başka pencerelerin arkasında kalıp gözden kaçmasın; diğerleri kişinin işini örtmez.
            let mut builder = WebviewWindowBuilder::new(app, id, WebviewUrl::App(format!("{id}.html").into()))
                .title(title)
                .inner_size(width, height)
                .min_inner_size(width.min(MIN_SIZE.0), height.min(MIN_SIZE.1))
                .resizable(true)
                .always_on_top(id == "mola")
                .focused(focus)
                .visible(false)
                .prevent_overflow_with_margin(LogicalSize::new(EDGE_MARGIN.0, EDGE_MARGIN.1))
                .center()
                .on_page_load(move |w, p| {
                    if p.event() == PageLoadEvent::Finished {
                        show_first(&w, focus);
                    }
                });
            // Ortalama ve sığdırma verilen konumun ekranında yapılır.
            if let Some((x, y)) = cursor_screen_center(app) {
                builder = builder.position(x, y);
            }
            let window = builder.build()?;
            // Web görünümünün zemini sayfanın zeminiyle aynı (koyu temada CSS Canvas = #1e1e1e).
            if window.theme().ok() == Some(Theme::Dark) {
                let _ = window.set_background_color(Some(Color(0x1e, 0x1e, 0x1e, 0xff)));
            }
            let yedek = window.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(2));
                show_first(&yedek, focus);
            });
            listen_commands(window);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("pencere açılamadı");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tepsi_komutlari() {
        assert_eq!(parse_command("odaklan"), Some(Command::Focus));
        assert_eq!(parse_command("odaklan\r"), Some(Command::Focus));
        assert_eq!(parse_command("sekme toplantilar"), Some(Command::Tab("toplantilar")));
        assert_eq!(parse_command("sekme  izinler "), Some(Command::Tab("izinler")));
        assert_eq!(parse_command("sekme"), None);
        assert_eq!(parse_command("sekme Bugun"), None);
        assert_eq!(parse_command("sekme a\"]');alert(1);//"), None);
        assert_eq!(parse_command("kapat"), None);
    }

    #[test]
    fn sekme_betigi() {
        assert_eq!(tab_script("gecmis"), r#"document.querySelector('[data-sekme="gecmis"]')?.click()"#);
    }
}
