//! Windows tepsi simgesi (bildirim alanı). Simge ve menü kendi iş parçacığında, o iş parçacığının
//! Win32 mesaj döngüsüyle yaşar; güncellemeler kanal + WM_APP iletisiyle aktarılır. Web motoru yok.
//! Masaüstü bildirimi: gizli bir pencereye bağlı geçici bir bildirim alanı simgesinin balonu
//! (Windows 10/11 bunu bildirim olarak gösterir); simge 15 sn sonra kaldırılır.
//! Cihaz kaydı: bilgisayar kayıtlı değilken servis giriş kodunu `HKLM\SOFTWARE\GTTS\Kayit`e yazar;
//! tepsi onu 5 sn'de bir okur, ilk görüşte tarayıcıda giriş sayfasını açar ve menüde "Bu bilgisayarı
//! kaydet" gösterir.
//! Windows 11 yeni simgeleri görev çubuğunun gizli alanına ("^") koyar: tepsi ilk açılışta kendi simgesini
//! görünür yapar (`promote_icon`).

use std::sync::mpsc as std_mpsc;

use gtts_agent_core::ipc::Status;
use tokio::sync::mpsc;
use tray_icon::{
    Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent,
    menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem},
};
use windows_sys::Win32::{
    Foundation::{ERROR_ALREADY_EXISTS, GetLastError, HWND},
    System::{
        Registry::{
            HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_SET_VALUE, REG_DWORD, RRF_RT_REG_DWORD, RRF_RT_REG_SZ,
            RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, RegSetKeyValueW,
        },
        Threading::{CreateMutexW, GetCurrentThreadId},
    },
    UI::{
        Shell::{NIF_ICON, NIF_INFO, NIIF_INFO, NIM_ADD, NIM_DELETE, NIM_MODIFY, NOTIFYICONDATAW, ShellExecuteW, Shell_NotifyIconW},
        WindowsAndMessaging::{
            CreateWindowExW, DispatchMessageW, GetMessageW, IDI_INFORMATION, KillTimer, LoadIconW, MSG, PM_NOREMOVE, PeekMessageW,
            PostThreadMessageW, SW_SHOWNORMAL, SetTimer, TranslateMessage, WM_APP, WM_TIMER,
        },
    },
};

use crate::{
    TrayCommand,
    ui_common::{can_start_day, logo_rgba, status_text, tr},
};

enum Update {
    Status(Option<Status>),
    Meeting(bool),
    Notify(String, String),
}

/// Balon simgesinin ekranda kalma süresi.
const BALLOON_MS: u32 = 15_000;
const BALLOON_ID: u32 = 0x6754;

/// UTF-16 alanına sığdırır (sonda NUL).
fn fill(dst: &mut [u16], s: &str) {
    let n = dst.len() - 1;
    for (d, c) in dst.iter_mut().zip(s.encode_utf16().take(n).chain(std::iter::repeat(0))) {
        *d = c;
    }
    dst[n] = 0;
}

/// Servisin bekleyen giriş kodunu yazdığı anahtar (agent: service.rs KAYIT_ANAHTARI).
const KAYIT_ANAHTARI: &str = "SOFTWARE\\GTTS\\Kayit";
/// Kayıtsız bilgisayarda giriş koduna bakma aralığı.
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
fn icon_keys() -> Option<std::collections::HashSet<Vec<u16>>> {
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
/// GTTS'in çalıştığını görmez. Değer hiç yoksa (kişi seçim yapmamış) 1 yazılır; kişi simgeyi sonradan
/// gizlerse Windows 0 yazar ve ona dokunulmaz.
///
/// Hangi anahtar GTTS'in: Explorer yeni simgenin anahtarını hemen açar ama içine yalnızca simgenin
/// görüntüsünü yazar; yolu (`ExecutablePath`) ve ipucunu dakikalar, hatta oturum sonra yazar (Windows 11'de
/// görüldü). Bu yüzden iki yol: `once` (simge eklenmeden önceki anahtar adları) verilirse sonradan beliren,
/// yolu henüz yazılmamış ya da GTTS tepsisi olan anahtar bizimdir (simge eklendikten hemen sonra bakılır);
/// her zaman da yolu `gtts-tray.exe` ve ipucu "GTTS" ile başlayan anahtar (önceki oturumlardan).
/// Simge bulunduysa `Some(true)`, henüz yoksa `Some(false)`; anahtarın kendisi yoksa (Windows 10: simgeler
/// zaten görünür) `None`.
fn promote_icon(once: Option<&std::collections::HashSet<Vec<u16>>>) -> Option<bool> {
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
        let bizim = yeni || (tepsi && read_sz(hkey, &alt, "InitialTooltip").is_some_and(|t| t.starts_with("GTTS")));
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

/// Bekleyen giriş: (doğrulama adresi, kod).
#[derive(Clone, PartialEq)]
struct Kayit {
    adres: String,
    kod: String,
}

fn read_kayit() -> Option<Kayit> {
    let adres = read_hklm(KAYIT_ANAHTARI, "Adres")?;
    // Anahtarı yalnızca yöneticiler ve servis yazabilir; yine de yalnızca web adresi açılır.
    if !(adres.starts_with("https://") || adres.starts_with("http://localhost")) {
        return None;
    }
    Some(Kayit {
        adres,
        kod: read_hklm(KAYIT_ANAHTARI, "Kod").unwrap_or_default(),
    })
}

/// Giriş sayfasını varsayılan tarayıcıda açar.
fn open_registration() {
    let Some(k) = read_kayit() else { return };
    let (verb, url) = (wide("open"), wide(&k.adres));
    // SAFETY: dizeler sıfırla biter; dönen değer yalnızca başarı için denetlenir.
    let rc = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            url.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if (rc as isize) <= 32 {
        tracing::warn!(kod = rc as isize, "giriş sayfası açılamadı");
    }
}

/// Bildirim balonları için gizli pencere ve geçici simge.
struct Balloon {
    hwnd: HWND,
    shown: bool,
    timer: usize,
}

impl Balloon {
    fn new() -> Self {
        let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
        // SAFETY: önceden tanımlı "STATIC" sınıfıyla, hiç gösterilmeyen bir pencere.
        let hwnd = unsafe {
            CreateWindowExW(0, class.as_ptr(), std::ptr::null(), 0, 0, 0, 0, 0, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null())
        };
        Self { hwnd, shown: false, timer: 0 }
    }

    fn show(&mut self, baslik: &str, govde: &str) {
        if self.hwnd.is_null() {
            tracing::warn!(baslik, "bildirim penceresi yok; balon gösterilemedi");
            return;
        }
        // SAFETY: NOTIFYICONDATAW düz bir C yapısıdır; sıfırla başlatılıp gereken alanlar doldurulur.
        let mut nid: NOTIFYICONDATAW = unsafe { std::mem::zeroed() };
        nid.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = self.hwnd;
        nid.uID = BALLOON_ID;
        nid.uFlags = NIF_ICON | NIF_INFO;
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
        // SAFETY: iş parçacığı zamanlayıcısı; WM_TIMER bu iş parçacığının döngüsüne gelir.
        unsafe {
            if self.timer != 0 {
                KillTimer(std::ptr::null_mut(), self.timer);
            }
            self.timer = SetTimer(std::ptr::null_mut(), 0, BALLOON_MS, None);
        }
    }

    fn hide(&mut self) {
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
            // SAFETY: iş parçacığının mesaj kuyruğu başlangıçta oluşturuldu.
            unsafe { PostThreadMessageW(self.thread_id, WM_APP, 0, 0) };
        }
    }

    pub async fn set_status(&self, status: Option<Status>) {
        self.post(Update::Status(status));
    }

    pub async fn set_meeting(&self, open: bool) {
        self.post(Update::Meeting(open));
    }
}

/// Masaüstü bildirimi (tepsi iş parçacığındaki balon).
pub async fn notify(tray: Option<&Tray>, baslik: &str, govde: &str) {
    match tray {
        Some(t) => t.post(Update::Notify(baslik.to_owned(), govde.to_owned())),
        None => tracing::warn!(baslik, "tepsi yok; bildirim gösterilemedi"),
    }
}

fn icon(active: bool) -> Option<Icon> {
    Icon::from_rgba(logo_rgba(32, active).to_vec(), 32, 32).ok()
}

fn command(id: &str) -> Option<TrayCommand> {
    if id == "kayit" {
        open_registration();
        return None;
    }
    Some(match id {
        "panel" => TrayCommand::Panel,
        "basla" => TrayCommand::StartDay,
        "toplanti" => TrayCommand::ToggleMeeting,
        "plan" => TrayCommand::Plan,
        "rapor" => TrayCommand::Report,
        "saha" => TrayCommand::FieldDay,
        "izin" => TrayCommand::OpenWindow("izin"),
        "hesap" => TrayCommand::OpenWindow("hesap"),
        "sorun" => TrayCommand::OpenWindow("sorun"),
        "hakkinda" => TrayCommand::OpenWindow("hakkinda"),
        "cikis" => TrayCommand::Quit,
        _ => return None,
    })
}

fn tooltip(status: Option<&Status>, kayit: Option<&Kayit>) -> &'static str {
    if status.is_none() && kayit.is_some() { tr("GTTS: bu bilgisayar kayıtlı değil") } else { status_text(status) }
}

fn menu(status: Option<&Status>, meeting_open: bool, kayit: Option<&Kayit>) -> Menu {
    let connected = status.is_some();
    let menu = Menu::new();
    let _ = menu.append(&MenuItem::with_id("durum", tooltip(status, kayit), false, None));
    if let (None, Some(k)) = (status, kayit) {
        let _ = menu.append(&MenuItem::with_id("kayit", tr("Bu bilgisayarı kaydet… (kod {kod})").replace("{kod}", &k.kod), true, None));
    }
    let _ = menu.append(&PredefinedMenuItem::separator());
    let _ = menu.append(&MenuItem::with_id("panel", tr("Bugünüm…"), true, None));
    if can_start_day(status) {
        let _ = menu.append(&MenuItem::with_id("basla", tr("Güne başla"), true, None));
    }
    let meeting = tr(if meeting_open { "Toplantı bitti" } else { "Toplantıya giriyorum…" });
    let _ = menu.append_items(&[
        &MenuItem::with_id("toplanti", meeting, connected, None),
        &MenuItem::with_id("plan", tr("Sabah planı…"), connected, None),
        &MenuItem::with_id("rapor", tr("Akşam raporu / Günü kapat…"), connected, None),
        &MenuItem::with_id("saha", tr("Saha bildirimi…"), connected, None),
        &MenuItem::with_id("izin", tr("İzin talebi…"), connected, None),
        &PredefinedMenuItem::separator(),
        &MenuItem::with_id("hesap", tr("Hesabım…"), true, None),
        &MenuItem::with_id("sorun", tr("Sorun bildir…"), connected, None),
        &MenuItem::with_id("hakkinda", tr("GTTS hakkında"), true, None),
    ]);
    if crate::ui_common::can_quit(status) {
        let _ = menu.append(&MenuItem::with_id("cikis", tr("Çıkış"), true, None));
    }
    menu
}

fn build(status: Option<&Status>, meeting_open: bool) -> anyhow::Result<TrayIcon> {
    // Sol tık "Bugünüm" panelini açar; menü sağ tıkla.
    let mut b = TrayIconBuilder::new()
        .with_tooltip(status_text(status))
        .with_menu(Box::new(menu(status, meeting_open, None)))
        .with_menu_on_left_click(false);
    if let Some(i) = icon(status.is_some_and(|s| s.toplaniyor)) {
        b = b.with_icon(i);
    }
    Ok(b.build()?)
}

/// Oturum başına tek tepsi: oturum açılışında Run kaydı ile ajan servisi (tray_launch) aynı anda
/// başlatabilir. Kilit (Local\ ad alanı, oturuma özgü) süreç boyunca tutulur. İkinci kopya `false` alır.
pub fn single_instance() -> bool {
    let name: Vec<u16> = "Local\\GttsTepsi".encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: ad sıfırla biten UTF-16 dizedir; tutamaç bilerek kapatılmaz (süreç bitince bırakılır).
    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
        !(handle.is_null() || GetLastError() == ERROR_ALREADY_EXISTS)
    }
}

pub async fn spawn(cmd: mpsc::UnboundedSender<TrayCommand>) -> Option<Tray> {
    let click = cmd.clone();
    TrayIconEvent::set_event_handler(Some(move |e: TrayIconEvent| {
        if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
            let _ = click.send(TrayCommand::Panel);
        }
    }));
    MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |e: MenuEvent| {
        if let Some(c) = command(e.id.as_ref()) {
            let _ = cmd.send(c);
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
            let (mut status, mut meeting_open) = (None::<Status>, false);
            let once = icon_keys();
            let tray = match build(None, false) {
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
            let (mut kayit, mut sayfa_acildi) = (None::<Kayit>, false);
            // SAFETY: iş parçacığı zamanlayıcısı; WM_TIMER bu iş parçacığının döngüsüne gelir.
            let kayit_timer = unsafe { SetTimer(std::ptr::null_mut(), 0, KAYIT_YOKLAMA_MS, None) };
            let _ = ready_tx.send(Some(unsafe { GetCurrentThreadId() }));
            let refresh = |status: Option<&Status>, meeting_open: bool, kayit: Option<&Kayit>| {
                let _ = tray.set_icon(icon(status.is_some_and(|s| s.toplaniyor)));
                let _ = tray.set_tooltip(Some(tooltip(status, kayit)));
                tray.set_menu(Some(Box::new(menu(status, meeting_open, kayit))));
            };
            // SAFETY: standart Win32 mesaj döngüsü; tepsi penceresinin iletileri buradan dağıtılır.
            while unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) } > 0 {
                if msg.message == WM_TIMER && msg.hwnd.is_null() && msg.wParam == balloon.timer {
                    balloon.hide();
                    continue;
                }
                if msg.message == WM_TIMER && msg.hwnd.is_null() && msg.wParam == kayit_timer {
                    // Ajana bağlıyken bilgisayar kayıtlıdır; değilse servisin bekleyen kodu okunur.
                    let yeni = if status.is_none() { read_kayit() } else { None };
                    if yeni != kayit {
                        // Kurulumdan sonra (ya da kayıtsız bilgisayarda oturum açılınca) bir kez: tarayıcı ve bildirim.
                        if yeni.is_some() && !sayfa_acildi {
                            sayfa_acildi = true;
                            open_registration();
                            balloon.show(
                                tr("GTTS: bu bilgisayarı kaydedin"),
                                tr("Açılan sayfada şirket e-postanız ve şifrenizle giriş yapın. Sayfa açılmadıysa GTTS simgesine sağ tıklayıp \"Bu bilgisayarı kaydet\"i seçin."),
                            );
                        }
                        kayit = yeni;
                        refresh(status.as_ref(), meeting_open, kayit.as_ref());
                    }
                    continue;
                }
                if msg.message == WM_APP && msg.hwnd.is_null() {
                    for u in rx.try_iter() {
                        match u {
                            Update::Status(s) => status = s,
                            Update::Meeting(m) => meeting_open = m,
                            Update::Notify(baslik, govde) => balloon.show(&baslik, &govde),
                        }
                    }
                    if status.is_some() {
                        kayit = None;
                    }
                    refresh(status.as_ref(), meeting_open, kayit.as_ref());
                    continue;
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
