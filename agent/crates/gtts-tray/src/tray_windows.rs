//! Windows tepsi simgesi (bildirim alanı). Simge ve menü kendi iş parçacığında, o iş parçacığının
//! Win32 mesaj döngüsüyle yaşar; güncellemeler kanal + WM_APP iletisiyle aktarılır. Web motoru yok.
//! Simge, ipucu ve menü yalnızca çizilen metin değişince yenilenir (ajan durumu kayıt sayısı değiştikçe
//! gelir; menü boşuna yeniden kurulmaz).
//!
//! Masaüstü bildirimi: gizli bir pencereye bağlı geçici bir bildirim alanı simgesinin balonu
//! (Windows 10/11 bunu bildirim olarak gösterir). Balona tıklanınca (NIN_BALLOONUSERCLICK) bildirimin
//! eylemi yapılır (ör. ana pencere ilgili sekmede açılır). Simge ve eylem; bildirime tıklanana, yenisi
//! gelene ya da 4 saat geçene kadar kalır: Windows, kişi bilgisayarın başında değilken bildirimi ekranda
//! tutar ve döndüğünde tıklanabilmelidir. Kaldırırken bildirim önce boş metinle geri çekilir, çünkü
//! simgeyi silmek Windows 11'de ekrandaki bildirimi kaldırmıyor.
//!
//! Cihaz kaydı: bilgisayar kayıtlı değilken servis giriş kodunu ve son kayıt hatasını
//! `HKLM\SOFTWARE\GTTS\Kayit`e yazar; tepsi onu 5 sn'de bir okur, ilk görüşte tarayıcıda giriş sayfasını
//! açar ve menüde "Bu bilgisayarı kaydet" gösterir. Kayıt tamamlanınca servis anahtarı siler.
//!
//! Windows 11 yeni simgeleri görev çubuğunun gizli alanına ("^") koyar: tepsi ilk açılışta kendi simgesini
//! görünür yapar (`promote_icon`).

use std::{collections::HashSet, sync::mpsc as std_mpsc};

use tokio::sync::mpsc;
use tray_icon::{
    Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent,
    menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem},
};
use windows_sys::Win32::{
    Foundation::{ERROR_ALREADY_EXISTS, GetLastError, HWND, LPARAM, LRESULT, WPARAM},
    System::{
        LibraryLoader::GetModuleHandleW,
        Registry::{
            HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_SET_VALUE, REG_DWORD, RRF_RT_REG_DWORD, RRF_RT_REG_SZ,
            RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, RegSetKeyValueW,
        },
        Threading::{CreateMutexW, GetCurrentThreadId},
    },
    UI::{
        Shell::{
            NIF_ICON, NIF_INFO, NIF_MESSAGE, NIIF_INFO, NIM_ADD, NIM_DELETE, NIM_MODIFY, NIN_BALLOONUSERCLICK, NOTIFYICONDATAW, ShellExecuteW,
            Shell_NotifyIconW,
        },
        WindowsAndMessaging::{
            AllowSetForegroundWindow, CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, IDI_INFORMATION, KillTimer, LoadIconW, MSG,
            PM_NOREMOVE, PeekMessageW, PostThreadMessageW, RegisterClassExW, SW_SHOWNORMAL, SetTimer, TranslateMessage, WM_APP, WM_HOTKEY, WM_TIMER,
            WNDCLASSEXW,
        },
    },
};

use crate::{
    TrayCommand,
    ui_common::{MenuEntry, Registration, Rendered, View, logo_rgba, render, tr},
};

enum Update {
    View(Box<View>),
    Notify { baslik: String, govde: String, click: Option<TrayCommand> },
    /// Yeniden giriş tamamlandı: ekranda "yeniden giriş gerekli" bildirimi varsa geri çekilir.
    ReloginDone,
}

/// Balona tıklanınca yapılacak.
enum Click {
    Command(TrayCommand),
    /// Kayıt sayfasını aç (adres kayıt anahtarından okunur).
    Registration,
}

/// Balon simgesinin ve tıklama eyleminin en uzun ömrü (4 saat; bkz. modül açıklaması).
const BALLOON_MS: u32 = 4 * 60 * 60 * 1000;
const BALLOON_ID: u32 = 0x6754;
/// Balon simgesinin olayları bu iletiyle gizli pencereye gelir.
const WM_BALLOON: u32 = WM_APP + 1;
/// Ctrl+Alt+G genel kısayolunun kimliği (RegisterHotKey).
const KISAYOL_ID: i32 = 1;
/// Balona tıklandı (pencere işlevinden iş parçacığının döngüsüne).
const WM_BALLOON_CLICK: u32 = WM_APP + 2;
/// İpucu alanı 128 UTF-16 birimi (sondaki NUL dahil).
const TOOLTIP_MAX: usize = 127;

/// UTF-16 alanına sığdırır (sonda NUL).
fn fill(dst: &mut [u16], s: &str) {
    let n = dst.len() - 1;
    for (d, c) in dst.iter_mut().zip(s.encode_utf16().take(n).chain(std::iter::repeat(0))) {
        *d = c;
    }
    dst[n] = 0;
}

/// Servisin bekleyen giriş kodunu ve kayıt hatasını yazdığı anahtar (agent: service.rs KAYIT_ANAHTARI).
const KAYIT_ANAHTARI: &str = "SOFTWARE\\GTTS\\Kayit";
/// Kayıtsız bilgisayarda giriş koduna bakma aralığı; tepsi güncellemeleri de en geç bu aralıkla işlenir.
const KAYIT_YOKLAMA_MS: u32 = 5_000;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn read_hklm(subkey: &str, name: &str) -> Option<String> {
    read_sz(HKEY_LOCAL_MACHINE, &wide(subkey), name)
}

/// `subkey` sıfırla biten UTF-16 dizedir.
fn read_sz(root: HKEY, subkey: &[u16], name: &str) -> Option<String> {
    let name = wide(name);
    let mut buf = vec![0u16; 1024];
    let mut len = (buf.len() * 2) as u32;
    // SAFETY: tampon `len` bayttır; işaretçiler çağrı boyunca yaşar.
    let rc = unsafe {
        RegGetValueW(
            root,
            subkey.as_ptr(),
            name.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            buf.as_mut_ptr().cast(),
            &mut len,
        )
    };
    if rc != 0 {
        return None;
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Some(String::from_utf16_lossy(&buf[..end])).filter(|v| !v.is_empty())
}

const SIMGE_AYARLARI: &str = "Control Panel\\NotifyIconSettings";

/// Explorer'ın bildirim alanı simge anahtarlarının adları (sıfırla biten UTF-16); anahtar yoksa (Windows 10)
/// `None`.
fn icon_keys() -> Option<HashSet<Vec<u16>>> {
    let kok = wide(SIMGE_AYARLARI);
    let mut hkey: HKEY = std::ptr::null_mut();
    // SAFETY: tutamaç aşağıda kapatılır; ad sıfırla biten UTF-16 dizedir.
    if unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, kok.as_ptr(), 0, KEY_READ, &mut hkey) } != 0 {
        return None;
    }
    let adlar = subkeys(hkey).collect();
    // SAFETY: yukarıda açılan tutamaç.
    unsafe { RegCloseKey(hkey) };
    Some(adlar)
}

/// Açık bir kayıt anahtarının alt anahtar adları (sıfırla biten UTF-16).
fn subkeys(hkey: HKEY) -> impl Iterator<Item = Vec<u16>> {
    (0..).map_while(move |i| {
        let mut ad = [0u16; 256];
        let mut len = ad.len() as u32;
        // SAFETY: `ad` `len` karakterlik tampondur; kullanılmayan çıktılar boş işaretçi.
        let rc = unsafe {
            RegEnumKeyExW(hkey, i, ad.as_mut_ptr(), &mut len, std::ptr::null(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut())
        };
        (rc == 0).then(|| ad[..len as usize].iter().copied().chain(std::iter::once(0)).collect())
    })
}

/// Explorer her bildirim alanı simgesi için `HKCU\Control Panel\NotifyIconSettings` altında bir anahtar
/// açar; `IsPromoted = 1` simgeyi görev çubuğunda gösterir, yoksa simge gizli alanda ("^") kalır ve kişi
/// SyncHUB'ın çalıştığını görmez. Değer hiç yoksa (kişi seçim yapmamış) 1 yazılır; kişi simgeyi sonradan
/// gizlerse Windows 0 yazar ve ona dokunulmaz.
///
/// Hangi anahtar SyncHUB'ın: Explorer yeni simgenin anahtarını hemen açar ama içine yalnızca simgenin
/// görüntüsünü yazar; yolu (`ExecutablePath`) ve ipucunu dakikalar, hatta oturum sonra yazar (Windows 11'de
/// görüldü). Bu yüzden iki yol: `once` (simge eklenmeden önceki anahtar adları) verilirse sonradan beliren,
/// yolu henüz yazılmamış ya da SyncHUB tepsisi olan anahtar bizimdir (simge eklendikten hemen sonra bakılır);
/// her zaman da yolu `gtts-tray.exe` ve ipucu "SyncHUB" ile başlayan anahtar (önceki oturumlardan).
/// Simge bulunduysa `Some(true)`, henüz yoksa `Some(false)`; anahtarın kendisi yoksa (Windows 10: simgeler
/// zaten görünür) `None`.
fn promote_icon(once: Option<&HashSet<Vec<u16>>>) -> Option<bool> {
    let kok = wide(SIMGE_AYARLARI);
    let mut hkey: HKEY = std::ptr::null_mut();
    // SAFETY: tutamaç aşağıda kapatılır; ad sıfırla biten UTF-16 dizedir.
    if unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, kok.as_ptr(), 0, KEY_READ | KEY_SET_VALUE, &mut hkey) } != 0 {
        return None;
    }
    let deger = wide("IsPromoted");
    let mut bulundu = false;
    for alt in subkeys(hkey) {
        let yol = read_sz(hkey, &alt, "ExecutablePath");
        let tepsi = yol.as_deref().is_some_and(|y| y.to_lowercase().ends_with("\\gtts-tray.exe"));
        let yeni = once.is_some_and(|o| !o.contains(&alt)) && (yol.is_none() || tepsi);
        let bizim = yeni || (tepsi && read_sz(hkey, &alt, "InitialTooltip").is_some_and(|t| t.starts_with("SyncHUB")));
        if !bizim {
            continue;
        }
        bulundu = true;
        let (mut v, mut vlen) = (0u32, 4u32);
        // SAFETY: `v` 4 baytlık DWORD tamponudur.
        let var = unsafe {
            RegGetValueW(hkey, alt.as_ptr(), deger.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), (&raw mut v).cast(), &mut vlen)
        } == 0;
        if !var {
            let bir = 1u32;
            // SAFETY: 4 baytlık DWORD yazılır; anahtar KEY_SET_VALUE ile açıldı.
            let rc = unsafe { RegSetKeyValueW(hkey, alt.as_ptr(), deger.as_ptr(), REG_DWORD, (&raw const bir).cast(), 4) };
            if rc == 0 {
                tracing::info!("tepsi simgesi görev çubuğunda gösteriliyor");
            } else {
                tracing::warn!(kod = rc, "tepsi simgesi görünür yapılamadı");
            }
        }
    }
    // SAFETY: yukarıda açılan tutamaç.
    unsafe { RegCloseKey(hkey) };
    Some(bulundu)
}

/// Ajan servisi cihaz uzaktan silinince buraya silinme zamanını yazar (agent: service.rs SILINDI_ANAHTARI).
pub fn device_removed() -> bool {
    read_hklm("SOFTWARE\\GTTS\\Silindi", "Zaman").is_some()
}

/// Kayıtsız bilgisayarın kayıt anahtarı: giriş sayfası (adres, kod) ve son kayıt denemesinin hatası.
/// Hata tek başına da olabilir (ör. sunucuya ulaşılamadı; giriş sayfası henüz yok).
#[derive(Clone, PartialEq)]
struct Kayit {
    adres: Option<String>,
    kod: Option<String>,
    hata: Option<String>,
}

impl Kayit {
    fn registration(&self) -> Registration {
        Registration { kod: self.adres.as_ref().map(|_| self.kod.clone().unwrap_or_default()), hata: self.hata.clone() }
    }
}

/// Yalnızca web adresi açılır (anahtarı yalnızca yöneticiler ve servis yazabilir; yine de).
fn web_address(adres: &str) -> bool {
    adres.starts_with("https://") || adres.starts_with("http://localhost")
}

fn read_kayit() -> Option<Kayit> {
    let adres = read_hklm(KAYIT_ANAHTARI, "Adres").filter(|a| web_address(a));
    let hata = read_hklm(KAYIT_ANAHTARI, "Hata");
    if adres.is_none() && hata.is_none() {
        return None;
    }
    let kod = adres.as_ref().map(|_| read_hklm(KAYIT_ANAHTARI, "Kod").unwrap_or_default());
    Some(Kayit { adres, kod, hata })
}

/// Bilgisayar kaydı bekleniyor mu (servis kayıt anahtarını yazdı): ajan servisi o sırada çalışmaz.
pub fn registration_pending() -> bool {
    read_kayit().is_some()
}

/// Adresi varsayılan tarayıcıda açar (yalnızca web adresi).
pub fn open_url(adres: &str) {
    if !web_address(adres) {
        tracing::warn!("web adresi olmayan adres açılmadı");
        return;
    }
    let (verb, url) = (wide("open"), wide(adres));
    // SAFETY: dizeler sıfırla biter; dönen değer yalnızca başarı için denetlenir.
    let rc = unsafe { ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), url.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL) };
    if (rc as isize) <= 32 {
        tracing::warn!(kod = rc as isize, "sayfa tarayıcıda açılamadı");
    }
}

/// Kayıt (giriş) sayfasını varsayılan tarayıcıda açar.
fn open_registration() {
    if let Some(adres) = read_kayit().and_then(|k| k.adres) {
        open_url(&adres);
    }
}

/// Pencere sürecine ön plana geçme izni verir: tepsi kişinin tıklamasıyla bu izne sahipken açılan ya da
/// öne getirilen pencere odağı alabilsin (yoksa Windows yalnızca görev çubuğu düğmesini yakıp söndürür).
pub fn allow_foreground(pid: u32) {
    // SAFETY: yalnızca süreç kimliği alır.
    if unsafe { AllowSetForegroundWindow(pid) } == 0 {
        tracing::debug!(pid, "ön plan izni verilemedi");
    }
}

/// Balon simgesinin pencere işlevi: balona tıklanınca iş parçacığının döngüsüne haber verir.
unsafe extern "system" fn balloon_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    // Simge sürüm 4 değilken lParam olayın kendisi, sürüm 4'te alt sözcüğü: ikisinde de alt sözcük.
    if msg == WM_BALLOON && (lparam as u32 & 0xFFFF) == NIN_BALLOONUSERCLICK {
        // SAFETY: bu iş parçacığının kuyruğu var (pencere bu iş parçacığında oluşturuldu).
        unsafe { PostThreadMessageW(GetCurrentThreadId(), WM_BALLOON_CLICK, 0, 0) };
        return 0;
    }
    // SAFETY: işlenmeyen iletiler varsayılan işleve.
    unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
}

/// Bildirim balonları için gizli pencere ve geçici simge.
struct Balloon {
    hwnd: HWND,
    shown: bool,
    timer: usize,
    click: Option<Click>,
}

impl Balloon {
    fn new() -> Self {
        let class = wide("GttsBildirim");
        // SAFETY: sınıf yapısı sıfırla başlatılıp gereken alanlar doldurulur; ad ve işlev süreç boyunca yaşar.
        let hwnd = unsafe {
            let instance = GetModuleHandleW(std::ptr::null());
            let mut wc: WNDCLASSEXW = std::mem::zeroed();
            wc.cbSize = size_of::<WNDCLASSEXW>() as u32;
            wc.lpfnWndProc = Some(balloon_proc);
            wc.hInstance = instance;
            wc.lpszClassName = class.as_ptr();
            RegisterClassExW(&wc);
            // Hiç gösterilmeyen pencere (balon simgesinin sahibi).
            CreateWindowExW(0, class.as_ptr(), std::ptr::null(), 0, 0, 0, 0, 0, std::ptr::null_mut(), std::ptr::null_mut(), instance, std::ptr::null())
        };
        if hwnd.is_null() {
            tracing::warn!("bildirim penceresi oluşturulamadı");
        }
        Self { hwnd, shown: false, timer: 0, click: None }
    }

    fn show(&mut self, baslik: &str, govde: &str, click: Option<Click>) {
        if self.hwnd.is_null() {
            tracing::warn!(baslik, "bildirim penceresi yok; balon gösterilemedi");
            return;
        }
        // SAFETY: NOTIFYICONDATAW düz bir C yapısıdır; sıfırla başlatılıp gereken alanlar doldurulur.
        let mut nid: NOTIFYICONDATAW = unsafe { std::mem::zeroed() };
        nid.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = self.hwnd;
        nid.uID = BALLOON_ID;
        nid.uFlags = NIF_ICON | NIF_INFO | NIF_MESSAGE;
        nid.uCallbackMessage = WM_BALLOON;
        // SAFETY: sistem simgesi; serbest bırakılmaz.
        nid.hIcon = unsafe { LoadIconW(std::ptr::null_mut(), IDI_INFORMATION) };
        nid.dwInfoFlags = NIIF_INFO;
        fill(&mut nid.szInfoTitle, baslik);
        fill(&mut nid.szInfo, if govde.is_empty() { " " } else { govde });
        // SAFETY: `nid` bu çağrı boyunca geçerli.
        let ok = unsafe { Shell_NotifyIconW(if self.shown { NIM_MODIFY } else { NIM_ADD }, &nid) } != 0;
        if !ok {
            tracing::warn!(baslik, "bildirim balonu gösterilemedi");
            return;
        }
        self.shown = true;
        self.click = click;
        // SAFETY: iş parçacığı zamanlayıcısı; WM_TIMER bu iş parçacığının döngüsüne gelir.
        unsafe {
            if self.timer != 0 {
                KillTimer(std::ptr::null_mut(), self.timer);
            }
            self.timer = SetTimer(std::ptr::null_mut(), 0, BALLOON_MS, None);
        }
    }

    fn hide(&mut self) {
        self.click = None;
        // SAFETY: yukarıdakiyle aynı simge kimliği.
        unsafe {
            if self.timer != 0 {
                KillTimer(std::ptr::null_mut(), self.timer);
                self.timer = 0;
            }
            if self.shown {
                let mut nid: NOTIFYICONDATAW = std::mem::zeroed();
                nid.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
                nid.hWnd = self.hwnd;
                nid.uID = BALLOON_ID;
                // Boş metinli balon ekrandaki bildirimi geri çeker; yalnızca silmek Windows 11'de yetmiyor.
                nid.uFlags = NIF_INFO;
                Shell_NotifyIconW(NIM_MODIFY, &nid);
                Shell_NotifyIconW(NIM_DELETE, &nid);
                self.shown = false;
            }
        }
    }
}

#[derive(Clone)]
pub struct Tray {
    tx: std_mpsc::Sender<Update>,
    thread_id: u32,
}

impl Tray {
    fn post(&self, u: Update) {
        if self.tx.send(u).is_ok() {
            // SAFETY: iş parçacığının mesaj kuyruğu başlangıçta oluşturuldu. Menü açıkken (modal döngü)
            // ileti kaybolabilir; güncelleme kanalda kalır ve en geç kayıt zamanlayıcısıyla işlenir.
            unsafe { PostThreadMessageW(self.thread_id, WM_APP, 0, 0) };
        }
    }

    pub async fn set_view(&self, view: View) {
        self.post(Update::View(Box::new(view)));
    }
}

/// Masaüstü bildirimi (tepsi iş parçacığındaki balon); tıklanınca `click` komutu verilir.
pub async fn notify(tray: Option<&Tray>, baslik: &str, govde: &str, click: Option<TrayCommand>) {
    match tray {
        Some(t) => t.post(Update::Notify { baslik: baslik.to_owned(), govde: govde.to_owned(), click }),
        None => tracing::warn!(baslik, "tepsi yok; bildirim gösterilemedi"),
    }
}

/// Yeniden giriş tamamlandı: "yeniden giriş gerekli" bildirimi ekranda kalmasın.
pub async fn relogin_done(tray: Option<&Tray>) {
    if let Some(t) = tray {
        t.post(Update::ReloginDone);
    }
}

fn icon(active: bool) -> Option<Icon> {
    Icon::from_rgba(logo_rgba(32, active).to_vec(), 32, 32).ok()
}

/// İpucu: durum satırı ve (varsa) ayrıntı; bildirim alanının sınırına sığdırılır.
fn tooltip(r: &Rendered) -> String {
    let metin = match &r.ayrinti {
        Some(a) => format!("{}\n{a}", r.baslik),
        None => r.baslik.clone(),
    };
    clip_utf16(&metin, TOOLTIP_MAX)
}

/// En fazla `max` UTF-16 birimine kısaltır (kısaldıysa sonda "…").
fn clip_utf16(s: &str, max: usize) -> String {
    if s.encode_utf16().count() <= max {
        return s.to_owned();
    }
    let mut out = String::new();
    let mut n = 1; // "…"
    for c in s.chars() {
        n += c.len_utf16();
        if n > max {
            break;
        }
        out.push(c);
    }
    out.push('…');
    out
}

/// Menü metni: Win32 menüsünde "&" kısayol imidir (bir "&" göstermek için "&&"), sekme kısayol ayıracıdır.
fn menu_label(s: &str) -> String {
    s.replace('&', "&&").replace('\t', " ")
}

fn menu(entries: &[MenuEntry]) -> Menu {
    let menu = Menu::new();
    for e in entries {
        let _ = match e {
            MenuEntry::Item { id, label, enabled } => menu.append(&MenuItem::with_id(*id, menu_label(label), *enabled, None)),
            MenuEntry::Separator => menu.append(&PredefinedMenuItem::separator()),
        };
    }
    menu
}

/// Çizilen hâli simgeye uygular; yalnızca değişen parça yenilenir (menü açıkken boşuna kurulmasın).
fn apply(tray: &TrayIcon, last: &mut Rendered, r: Rendered) {
    if r.renkli != last.renkli {
        let _ = tray.set_icon(icon(r.renkli));
    }
    let ipucu = tooltip(&r);
    if ipucu != tooltip(last) {
        let _ = tray.set_tooltip(Some(ipucu));
    }
    if r.menu != last.menu {
        tray.set_menu(Some(Box::new(menu(&r.menu))));
    }
    *last = r;
}

/// Kayıt hatası balonunun gövdesi (başlık zaten "Bilgisayar kaydı tamamlanamadı"; eski ajan "Kayıt tamamlanamadı:" yazar).
fn registration_error_body(hata: &str) -> &str {
    hata.strip_prefix("Bilgisayar kaydı tamamlanamadı:").or_else(|| hata.strip_prefix("Kayıt tamamlanamadı:")).map_or(hata, str::trim_start)
}

/// Oturum başına tek tepsi: oturum açılışında Run kaydı ile ajan servisi (tray_launch) aynı anda
/// başlatabilir. Kilit (Local\ ad alanı, oturuma özgü) süreç boyunca tutulur. İkinci kopya `false` alır.
pub fn single_instance() -> bool {
    let name = wide("Local\\GttsTepsi");
    // SAFETY: ad sıfırla biten UTF-16 dizedir; tutamaç bilerek kapatılmaz (süreç bitince bırakılır).
    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
        !(handle.is_null() || GetLastError() == ERROR_ALREADY_EXISTS)
    }
}

/// Tepsi iş parçacığının durumu: ajandan gelen görünüm ve kayıt anahtarından okunanlar.
struct State {
    view: View,
    kayit: Option<Kayit>,
    /// Bu çalışmada kayıt beklendi: kayıt tamamlanınca bir kez "kaydedildi" bildirimi.
    kayit_beklendi: bool,
    /// Giriş sayfası bu çalışmada kendiliğinden açıldı (bir kez).
    sayfa_acildi: bool,
    /// Gösterilen kayıt hataları (her farklı hata bir kez).
    hatalar: HashSet<String>,
}

impl State {
    /// Çizilecek görünüm: ajana bağlı değilken kayıt anahtarı da gösterilir.
    fn effective(&self) -> View {
        let kayit = if self.view.status.is_none() { self.kayit.as_ref().map(Kayit::registration) } else { None };
        View { kayit, ..self.view.clone() }
    }

    /// Kayıt anahtarını okur; değiştiyse true. İlk giriş sayfasında tarayıcıyı açar; yeni hatayı ve
    /// sayfayı balonla bildirir.
    fn poll_kayit(&mut self, balloon: &mut Balloon) -> bool {
        // Ajana bağlıyken bilgisayar kayıtlıdır; değilse servisin bekleyen kodu okunur.
        let yeni = if self.view.status.is_none() { read_kayit() } else { None };
        if yeni == self.kayit {
            return false;
        }
        if let Some(k) = &yeni {
            self.kayit_beklendi = true;
            let yeni_hata = k.hata.as_ref().filter(|h| self.hatalar.insert((*h).clone()));
            let tikla = || k.adres.as_ref().map(|_| Click::Registration);
            if let Some(h) = yeni_hata {
                balloon.show(tr("Bilgisayar kaydı tamamlanamadı"), registration_error_body(h), tikla());
            }
            // Kurulumdan sonra (ya da kayıtsız bilgisayarda oturum açılınca) bir kez: tarayıcı ve bildirim.
            if k.adres.is_some() && !self.sayfa_acildi {
                self.sayfa_acildi = true;
                open_registration();
                if yeni_hata.is_none() {
                    balloon.show(
                        tr("SyncHUB: bu bilgisayarı kaydet"),
                        tr("Açılan sayfada şirket e-postan ve şifrenle giriş yap. Sayfa açılmadıysa saatin yanındaki SyncHUB simgesine sağ tıklayıp \"Bu bilgisayarı kaydet\"i seç."),
                        tikla(),
                    );
                }
            }
        }
        self.kayit = yeni;
        true
    }

    fn set_view(&mut self, view: View, balloon: &mut Balloon) {
        let baglandi = self.view.status.is_none() && view.status.is_some();
        self.view = view;
        if baglandi {
            self.kayit = None;
            if std::mem::take(&mut self.kayit_beklendi) {
                balloon.show(tr("Bu bilgisayar kaydedildi"), tr("SyncHUB saatin yanındaki simgede çalışıyor."), None);
            }
        }
    }
}

pub async fn spawn(cmd: mpsc::UnboundedSender<TrayCommand>) -> Option<Tray> {
    let click = cmd.clone();
    TrayIconEvent::set_event_handler(Some(move |e: TrayIconEvent| match e {
        // Sol tık "Bugünüm" panelini açar; menü sağ tıkla.
        TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } => {
            let _ = click.send(TrayCommand::Panel(None));
        }
        // Menü açılıyor: yoklamalar hemen yapılsın (sonuç menü kapanınca işlenir).
        TrayIconEvent::Click { button: MouseButton::Right, button_state: MouseButtonState::Down, .. } => {
            let _ = click.send(TrayCommand::Refresh);
        }
        _ => {}
    }));
    let menu_cmd = cmd.clone();
    MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |e: MenuEvent| {
        if e.id.as_ref() == "kayit" {
            open_registration();
        } else if let Some(c) = crate::ui_common::command(e.id.as_ref()) {
            let _ = menu_cmd.send(c);
        }
    })));
    let (tx, rx) = std_mpsc::channel::<Update>();
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<Option<u32>>();
    std::thread::Builder::new()
        .name("gtts-tepsi".into())
        .spawn(move || {
            let mut msg: MSG = unsafe { std::mem::zeroed() };
            // SAFETY: PeekMessage bu iş parçacığının mesaj kuyruğunu oluşturur.
            unsafe { PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_NOREMOVE) };
            let once = icon_keys();
            let mut last = render(&View::default());
            let built = TrayIconBuilder::new()
                .with_tooltip(tooltip(&last))
                .with_menu(Box::new(menu(&last.menu)))
                .with_menu_on_left_click(false);
            let built = match icon(last.renkli) {
                Some(i) => built.with_icon(i),
                None => built,
            };
            let tray = match built.build() {
                Ok(t) => t,
                Err(e) => {
                    tracing::warn!(error = %e, "tepsi simgesi oluşturulamadı");
                    let _ = ready_tx.send(None);
                    return;
                }
            };
            // Yeni simgenin anahtarı eklendikten hemen sonra belirir: ilk dakika saniyede bir yeni anahtarlara
            // bakılır. Bulunamazsa (anahtar önceki çalışmadan kalma) yol ve ipucuyla: iki dakika 2 sn'de bir,
            // sonra dakikada bir (Explorer yolu geç yazar).
            std::thread::spawn(move || {
                let basla = std::time::Instant::now();
                loop {
                    let ilk_dakika = basla.elapsed().as_secs() < 60;
                    if promote_icon(once.as_ref().filter(|_| ilk_dakika)) != Some(false) {
                        break;
                    }
                    let bekle = match basla.elapsed().as_secs() {
                        0..60 => 1,
                        60..180 => 2,
                        _ => 60,
                    };
                    std::thread::sleep(std::time::Duration::from_secs(bekle));
                }
            });
            let mut balloon = Balloon::new();
            let mut state = State { view: View::default(), kayit: None, kayit_beklendi: false, sayfa_acildi: false, hatalar: HashSet::new() };
            // SAFETY: iş parçacığı zamanlayıcısı; WM_TIMER bu iş parçacığının döngüsüne gelir.
            let kayit_timer = unsafe { SetTimer(std::ptr::null_mut(), 0, KAYIT_YOKLAMA_MS, None) };
            // Ctrl+Alt+G: "Bugünüm" penceresi her yerden açılır. WM_HOTKEY bu iş parçacığının kuyruğuna gelir.
            // Başka bir uygulama aynı tuşu aldıysa kısayol olmadan devam edilir.
            {
                use windows_sys::Win32::UI::Input::KeyboardAndMouse::{MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, RegisterHotKey};
                // SAFETY: pencere tutamacı yok (iş parçacığı kuyruğu); kimlik bu süreçte tekil.
                if unsafe { RegisterHotKey(std::ptr::null_mut(), KISAYOL_ID, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, u32::from(b'G')) } == 0 {
                    tracing::info!("Ctrl+Alt+G kısayolu alınamadı (başka bir uygulama kullanıyor olabilir)");
                }
            }
            let _ = ready_tx.send(Some(unsafe { GetCurrentThreadId() }));
            // SAFETY: standart Win32 mesaj döngüsü; tepsi penceresinin iletileri buradan dağıtılır.
            while unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) } > 0 {
                if msg.hwnd.is_null() {
                    let mut degisti = false;
                    match msg.message {
                        WM_TIMER if msg.wParam == balloon.timer => {
                            balloon.hide();
                            continue;
                        }
                        WM_BALLOON_CLICK => {
                            match balloon.click.take() {
                                Some(Click::Command(c)) => {
                                    let _ = cmd.send(c);
                                }
                                Some(Click::Registration) => open_registration(),
                                None => {}
                            }
                            balloon.hide();
                            continue;
                        }
                        WM_TIMER if msg.wParam == kayit_timer => degisti = state.poll_kayit(&mut balloon),
                        WM_HOTKEY if msg.wParam == KISAYOL_ID as usize => {
                            let _ = cmd.send(TrayCommand::Panel(None));
                            continue;
                        }
                        _ => {}
                    }
                    if matches!(msg.message, WM_TIMER | WM_APP) {
                        // Güncellemeler: WM_APP ile, menü açıkken kaybolduysa zamanlayıcıyla.
                        for u in rx.try_iter() {
                            match u {
                                Update::View(v) => {
                                    state.set_view(*v, &mut balloon);
                                    degisti = true;
                                }
                                Update::Notify { baslik, govde, click } => balloon.show(&baslik, &govde, click.map(Click::Command)),
                                Update::ReloginDone => {
                                    if matches!(balloon.click, Some(Click::Command(TrayCommand::Relogin))) {
                                        balloon.hide();
                                    }
                                }
                            }
                        }
                        if degisti {
                            apply(&tray, &mut last, render(&state.effective()));
                        }
                        continue;
                    }
                }
                unsafe {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
        })
        .ok()?;
    let thread_id = ready_rx.await.ok()??;
    Some(Tray { tx, thread_id })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ipucu_sinira_sigar() {
        let uzun = "ğ".repeat(200);
        let k = clip_utf16(&uzun, TOOLTIP_MAX);
        assert_eq!(k.encode_utf16().count(), TOOLTIP_MAX);
        assert!(k.ends_with('…'));
        assert_eq!(clip_utf16("kısa", TOOLTIP_MAX), "kısa");
        // Vekil çiftler bölünmez.
        let emoji = "😀".repeat(100);
        assert!(clip_utf16(&emoji, 9).encode_utf16().count() <= 9);
    }

    #[test]
    fn menu_metni() {
        assert_eq!(menu_label("Ar&Ge\tx"), "Ar&&Ge x");
        assert_eq!(registration_error_body("Kayıt tamamlanamadı: Kullanıcı aktif değil (403)"), "Kullanıcı aktif değil (403)");
        assert_eq!(registration_error_body("Bilgisayar kaydı tamamlanamadı: Kullanıcı aktif değil"), "Kullanıcı aktif değil");
        assert_eq!(registration_error_body("başka"), "başka");
    }
}
