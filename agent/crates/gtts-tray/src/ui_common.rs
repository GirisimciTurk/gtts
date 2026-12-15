//! Tepsinin platformdan bağımsız parçaları: gösterilen durum (ipucu ve menü), metinler ve dil, logo simgesi.
//!
//! Tepsi bir `View`den (ajanın durumu, açık toplantı, kapanış, kayıt) `Rendered` çizer; iki platform da
//! yalnızca çizilen metin değişince simgeyi, ipucunu ya da menüyü yeniler. Ajan durumu kayıt sayısı
//! değiştikçe (en sık 30 sn'de bir) gelir: menü açıkken yeniden kurulursa Windows'ta kapanır ya da titrer.

use std::sync::atomic::{AtomicBool, Ordering};

use chrono::{DateTime, Local, Timelike, Utc};
use gtts_agent_core::ipc::{CloseReason, Status};

use crate::TrayCommand;

/// Ayarlar'da dil İngilizce mi (sunucudaki tercih; tepsi yoklarken okur).
static ENGLISH: AtomicBool = AtomicBool::new(false);

/// Dili değiştirir; değiştiyse true (menü yeniden çizilmeli).
pub fn set_english(on: bool) -> bool {
    ENGLISH.swap(on, Ordering::Relaxed) != on
}

pub fn english() -> bool {
    ENGLISH.load(Ordering::Relaxed)
}

/// Ayarlar'da 12 saat sistemi mi (hatırlatma bildirimindeki ve ipucundaki saatler).
static TWELVE_HOUR: AtomicBool = AtomicBool::new(false);

pub fn set_twelve_hour(on: bool) -> bool {
    TWELVE_HOUR.swap(on, Ordering::Relaxed) != on
}

pub fn twelve_hour() -> bool {
    TWELVE_HOUR.load(Ordering::Relaxed)
}

/// Saat biçimi (Ayarlar'daki saat sistemine uyar).
pub fn time_format() -> &'static str {
    if twelve_hour() { "%-I:%M %p" } else { "%H:%M" }
}

/// Tepsi metinleri: Türkçe kaynak → seçili dil (sözlükte yoksa Türkçe kalır).
pub fn tr(metin: &'static str) -> &'static str {
    translate(english(), metin)
}

fn translate(english: bool, metin: &'static str) -> &'static str {
    if !english {
        return metin;
    }
    match metin {
        "SyncHUB: servis çalışmıyor" => "SyncHUB: service is not running",
        "SyncHUB: bağlanılıyor…" => "SyncHUB: connecting…",
        "SyncHUB: şu an kayıt yapılmıyor" => "SyncHUB: not recording",
        "SyncHUB: çevrimdışı" => "SyncHUB: offline",
        "SyncHUB: çevrimdışı, {n} kayıt bekliyor" => "SyncHUB: offline, {n} records waiting",
        "SyncHUB: kayıt yapılıyor" => "SyncHUB: recording",
        "SyncHUB: yeniden giriş gerekli" => "SyncHUB: sign-in required",
        "SyncHUB: kayıtlar gönderilemiyor" => "SyncHUB: records cannot be sent",
        "SyncHUB: bilgisayarın saati {sure} ileri; saati düzelt" => "SyncHUB: this computer's clock is {sure} fast; fix the clock",
        "SyncHUB: bilgisayarın saati {sure} geri; saati düzelt" => "SyncHUB: this computer's clock is {sure} slow; fix the clock",
        "{n} dk" => "{n} min",
        "{s} sa" => "{s} h",
        "{s} sa {n} dk" => "{s} h {n} min",
        "SyncHUB: toplantıdasın ({saat}{ek} beri)" => "SyncHUB: in a meeting (since {saat})",
        "Bugünüm…" => "My day…",
        "Güne başla" => "Start the day",
        "Takibi duraklat" => "Pause tracking",
        "Toplantıdan çıktım" => "I left the meeting",
        "Toplantıya giriyorum…" => "Entering a meeting…",
        "Sabah planı…" => "Morning plan…",
        "Akşam raporu / Günü kapat…" => "Evening report / Close the day…",
        "Saha bildirimi…" => "Field report…",
        "İzin talebi…" => "Leave request…",
        "Hesabım…" => "My account…",
        "SyncHUB: bu hesapta kapalı" => "SyncHUB: off for this account",
        "Bu bilgisayar başka bir hesapla kaydedildi. Bilgisayarın sahibiysen giriş yaparak bu hesapta da aç." => {
            "This computer was registered from another account. If it is yours, sign in to turn SyncHUB on here too."
        }
        "Açılan sayfada bilgisayarın sahibi giriş yapmalı (kod {kod})." => "The computer's owner should sign in on the page that opened (code {kod}).",
        "Bu hesapta SyncHUB'ı aç…" => "Turn on SyncHUB for this account…",
        "Giriş sayfasını aç… (kod {kod})" => "Open the sign-in page… (code {kod})",
        "SyncHUB bu hesapta açıldı" => "SyncHUB is on for this account",
        "Kayıtların artık bu hesapta da tutuluyor." => "Your time is now recorded in this account too.",
        "Sorun bildir…" => "Report a problem…",
        "SyncHUB hakkında" => "About SyncHUB",
        "Çıkış" => "Quit",
        "Yeniden giriş yap… (kod {kod})" => "Sign in again… (code {kod})",
        "SyncHUB bu bilgisayarda durduruldu" => "SyncHUB has been stopped on this computer",
        "Sistem yöneticisi bu bilgisayarda SyncHUB'ı durdurdu; kayıt yapılmıyor. Yeniden açılırsa SyncHUB kendiliğinden devam eder; yanlışlık varsa sistem yöneticisine başvur." => {
            "Your system administrator stopped SyncHUB on this computer; nothing is being recorded. SyncHUB resumes by itself if it is turned back on; if this is a mistake, contact your system administrator."
        }
        "SyncHUB bu bilgisayardan kaldırıldı" => "SyncHUB has been removed from this computer",
        "Sistem yöneticisi bu bilgisayarın SyncHUB kaydını sildi; kayıt durdu. Yanlışlık varsa sistem yöneticisine başvur." => {
            "Your system administrator deleted this computer's SyncHUB registration; recording stopped. If this is a mistake, contact your system administrator."
        }
        "SyncHUB: bu bilgisayar henüz kaydedilmedi" => "SyncHUB: this computer is not registered yet",
        "Bu bilgisayarı kaydet…" => "Register this computer…",
        "Bu bilgisayarı kaydet… (kod {kod})" => "Register this computer… (code {kod})",
        "SyncHUB: bu bilgisayarı kaydet" => "SyncHUB: register this computer",
        "Açılan sayfada şirket e-postan ve şifrenle giriş yap. Sayfa açılmadıysa saatin yanındaki SyncHUB simgesine sağ tıklayıp \"Bu bilgisayarı kaydet\"i seç." => {
            "Sign in with your company e-mail and password on the page that opened. If no page opened, right-click the SyncHUB icon and choose \"Register this computer\"."
        }
        "Bilgisayar kaydı tamamlanamadı" => "Computer registration could not be completed",
        "Bu bilgisayar kaydedildi" => "This computer has been registered",
        "SyncHUB saatin yanındaki simgede çalışıyor." => "SyncHUB runs in the icon next to the clock.",
        "Şimdi güncelle (sürüm {surum})" => "Update now (version {surum})",
        "SyncHUB güncelleniyor" => "SyncHUB is updating",
        "Birkaç dakika sürer; SyncHUB pencereleri kapanıp yeniden açılır." => "This takes a few minutes; SyncHUB windows will close and reopen.",
        "Bugünün özeti" => "Today's summary",
        "Bugünün bütün işleri tamamlandı ({b}/{b}). Eline sağlık!" => "All of today's work is done ({b}/{b}). Great job!",
        "Bugünün {b} işi açık; yaptıklarını işaretlemeyi unutma." => "Today's {b} work items are still open; remember to tick what you finished.",
        "Bugünün işlerinden {a}/{b} tamamlandı." => "{a}/{b} of today's work items are done.",
        "Açıklanmamış süren var; akşam raporunda açıklayabilirsin." => "You have unexplained time; you can explain it in the evening report.",
        "Sunucuda geçici bir sorun var; biraz sonra yeniden dene." => "The server has a temporary problem; try again shortly.",
        "Toplantı kaydedilemedi; biraz sonra yeniden dene." => "The meeting could not be saved; try again shortly.",
        "SyncHUB servisi çalışmıyor" => "The SyncHUB service is not running",
        "Bilgisayarı yeniden başlat; sürerse sistem yöneticisine haber ver." => "Restart the computer; if it persists, tell your system administrator.",
        "Oturumun sona erdi. Açılan sayfada şirket e-postan ve şifrenle giriş yap (kod {kod}); kayıtların bu bilgisayarda bekliyor." => {
            "Your session has ended. Sign in with your company e-mail and password on the page that opened (code {kod}); your records are waiting on this computer."
        }
        "Oturumun sona erdi. Giriş için buraya ya da menüdeki \"Yeniden giriş yap\"a tıkla (kod {kod}); kayıtların bu bilgisayarda bekliyor." => {
            "Your session has ended. To sign in, click here or \"Sign in again\" in the menu (code {kod}); your records are waiting on this computer."
        }
        "Toplantı" => "Meeting",
        "{dk} dk sonra toplantı: {baslik}" => "Meeting in {dk} min: {baslik}",
        "{bas}–{bit} · düzenleyen {ad}" => "{bas}–{bit} · organizer {ad}",
        "Hâlâ toplantıda mısın?" => "Still in the meeting?",
        "Bitince \"Toplantıdan çıktım\"ı seç." => "When it ends, choose \"I left the meeting\".",
        "Zaten toplantıdasın" => "You are already in a meeting",
        "Toplantı {saat}{ek} beri açık. Bitince \"Toplantıdan çıktım\"ı seç." => {
            "The meeting has been open since {saat}. When it ends, choose \"I left the meeting\"."
        }
        "Toplantı başlatılamadı" => "The meeting could not be started",
        "Toplantı bitirilemedi" => "The meeting could not be ended",
        "Sunucuya ulaşılamadı; bağlantını kontrol edip yeniden dene." => "The server could not be reached; check your connection and try again.",
        "SyncHUB servisine ulaşılamadı; biraz sonra yeniden dene." => "The SyncHUB service could not be reached; try again shortly.",
        "SyncHUB kapatıldı" => "SyncHUB has been closed",
        "Mesai başlayınca ({zaman}) kendiliğinden yeniden açılır." => "It reopens by itself when working hours start ({zaman}).",
        "SyncHUB çalışıyor ama simgesi görünmüyor" => "SyncHUB is running but its icon is not visible",
        "Bu masaüstünde tepsi alanı yok (GNOME'da AppIndicator eklentisi gerekir); SyncHUB arka planda çalışmaya devam ediyor. Ana pencere için: gtts-tray --durum" => {
            "This desktop has no tray area (GNOME needs the AppIndicator extension); SyncHUB keeps working in the background. For the main window run: gtts-tray --durum"
        }
        "Aç" => "Open",
        _ => metin,
    }
}

/// Windows: kayıtsız bilgisayarda servisin bildirdiği giriş kodu ve son kayıt hatası (`HKLM\SOFTWARE\GTTS\Kayit`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Registration {
    /// Giriş sayfası hazır: menüde "Bu bilgisayarı kaydet"; kod boş olabilir.
    pub kod: Option<String>,
    /// Son kayıt denemesinin hatası (ör. "Kayıt tamamlanamadı: Kullanıcı aktif bir çalışan değil (403)").
    pub hata: Option<String>,
}

/// Tepsinin gösterdiği her şey bundan çizilir.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct View {
    /// Ajan servisinin son durumu; bağlı değilken None.
    pub status: Option<Status>,
    /// Açık "Toplantıya giriyorum" toplantısının başlangıcı (sunucudaki kayıt).
    pub toplanti: Option<DateTime<Utc>>,
    /// Ajan kapanmayı istedi (cihaz devre dışı ya da silindi): tepsi birkaç saniye içinde kapanıyor.
    pub kapaniyor: Option<CloseReason>,
    /// Ajan servisine uzun süredir (2 dk) ulaşılamıyor; öncesi "bağlanılıyor".
    pub servis_yok: bool,
    /// Bilgisayar kayıtlı değil (yalnızca Windows; tepsi kayıt anahtarından okur).
    pub kayit: Option<Registration>,
}

/// Menü satırı: kimlik `command`la tepsi komutuna çevrilir.
#[derive(Debug, Clone, PartialEq)]
pub enum MenuEntry {
    Item { id: &'static str, label: String, enabled: bool },
    Separator,
}

/// Ekrana çizilen hâl. Öncekiyle aynıysa simge, ipucu ve menü yenilenmez.
#[derive(Debug, Clone, PartialEq)]
pub struct Rendered {
    /// Durum satırı (ipucu ve menünün ilk satırı).
    pub baslik: String,
    /// Durumun ayrıntısı (ajanın ya da servisin açıklaması); ipucunda ikinci satır, menüde ayrı satır.
    pub ayrinti: Option<String>,
    pub menu: Vec<MenuEntry>,
    /// Kayıt yapılıyor: renkli simge; değilse gri (şartname: toplama durumu her zaman görünür).
    pub renkli: bool,
}

pub fn render(v: &View) -> Rendered {
    let (baslik, ayrinti) = status_lines(v);
    let menu = menu_entries(v, &baslik, ayrinti.as_deref());
    Rendered { baslik, ayrinti, menu, renkli: v.kapaniyor.is_none() && v.status.as_ref().is_some_and(|s| s.toplaniyor) }
}

/// Ajanın kapat talebinin bildirimi: (başlık, gövde).
pub fn close_notice(neden: CloseReason) -> (&'static str, &'static str) {
    match neden {
        CloseReason::DevreDisi => (
            tr("SyncHUB bu bilgisayarda durduruldu"),
            tr("Sistem yöneticisi bu bilgisayarda SyncHUB'ı durdurdu; kayıt yapılmıyor. Yeniden açılırsa SyncHUB kendiliğinden devam eder; yanlışlık varsa sistem yöneticisine başvur."),
        ),
        CloseReason::Silindi => (
            tr("SyncHUB bu bilgisayardan kaldırıldı"),
            tr("Sistem yöneticisi bu bilgisayarın SyncHUB kaydını sildi; kayıt durdu. Yanlışlık varsa sistem yöneticisine başvur."),
        ),
    }
}

/// Durum satırı ve ayrıntısı. Öncelik: cihaz kapatıldı > bağlantı yok (kayıtsız / bağlanılıyor / servis
/// çalışmıyor) > yeniden giriş > sunucu kabul etmiyor > çevrimdışı > saat sapması > toplantı > kayıt.
pub fn status_lines(v: &View) -> (String, Option<String>) {
    if let Some(neden) = v.kapaniyor {
        let (baslik, govde) = close_notice(neden);
        return (baslik.to_owned(), Some(govde.to_owned()));
    }
    let Some(s) = &v.status else {
        if let Some(k) = &v.kayit {
            return (tr("SyncHUB: bu bilgisayar henüz kaydedilmedi").to_owned(), k.hata.clone());
        }
        return (tr(if v.servis_yok { "SyncHUB: servis çalışmıyor" } else { "SyncHUB: bağlanılıyor…" }).to_owned(), None);
    };
    if s.hesap_kapali {
        let ayrinti = match (&s.giris, s.sorun.as_deref().map(str::trim).filter(|t| !t.is_empty())) {
            (Some(g), _) => tr("Açılan sayfada bilgisayarın sahibi giriş yapmalı (kod {kod}).").replace("{kod}", &g.kod),
            (None, Some(sorun)) => sorun.to_owned(),
            (None, None) => tr("Bu bilgisayar başka bir hesapla kaydedildi. Bilgisayarın sahibiysen giriş yaparak bu hesapta da aç.").to_owned(),
        };
        return (tr("SyncHUB: bu hesapta kapalı").to_owned(), Some(ayrinti));
    }
    if s.giris.is_some() {
        return (tr("SyncHUB: yeniden giriş gerekli").to_owned(), None);
    }
    if let Some(sorun) = s.sorun.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        return (tr("SyncHUB: kayıtlar gönderilemiyor").to_owned(), Some(sorun.to_owned()));
    }
    if !s.sunucuya_bagli {
        let metin = match s.bekleyen {
            0 => tr("SyncHUB: çevrimdışı").to_owned(),
            n => tr("SyncHUB: çevrimdışı, {n} kayıt bekliyor").replace("{n}", &count_text(n)),
        };
        return (metin, None);
    }
    if let Some(sn) = s.saat_farki_sn.filter(|sn| sn.unsigned_abs() >= 60) {
        let metin = tr(if sn > 0 { "SyncHUB: bilgisayarın saati {sure} ileri; saati düzelt" } else { "SyncHUB: bilgisayarın saati {sure} geri; saati düzelt" });
        return (metin.replace("{sure}", &duration_text(sn.unsigned_abs())), None);
    }
    if let Some(bas) = v.toplanti {
        let (saat, ek) = since(bas);
        return (tr("SyncHUB: toplantıdasın ({saat}{ek} beri)").replace("{saat}", &saat).replace("{ek}", ek), None);
    }
    (tr(if s.toplaniyor { "SyncHUB: kayıt yapılıyor" } else { "SyncHUB: şu an kayıt yapılmıyor" }).to_owned(), None)
}

/// Bekleyen kayıt sayısı: 99'a kadar tam, sonra "100+" (her olayda değişip ipucunu yenilemesin).
fn count_text(n: u64) -> String {
    if n > 99 { "100+".to_owned() } else { n.to_string() }
}

/// Süre (sn): "5 dk", "2 sa", "1 sa 5 dk" (dakikaya yuvarlanır).
fn duration_text(sn: u64) -> String {
    let dk = (sn + 30) / 60;
    match (dk / 60, dk % 60) {
        (0, n) => tr("{n} dk").replace("{n}", &n.to_string()),
        (s, 0) => tr("{s} sa").replace("{s}", &s.to_string()),
        (s, n) => tr("{s} sa {n} dk").replace("{s}", &s.to_string()).replace("{n}", &n.to_string()),
    }
}

/// Gün sonu bildiriminin metni: bugünün işlerinden kaçı tamamlandı (`/agent/day/bugun/work`); saat yazılmaz
/// (ana ekranla aynı, 11 Aralık 2026). Gün kapanmadıysa ve 10 dakikadan uzun açıklanmamış süre varsa akşam
/// raporu hatırlatılır (`/agent/day/bugun/summary`). Söylenecek bir şey yoksa `None`.
pub fn day_summary_text(isler: &serde_json::Value, ozet: &serde_json::Value) -> Option<String> {
    let mut satirlar = Vec::new();
    if let Some(liste) = isler["isler"].as_array().filter(|l| !l.is_empty()) {
        let (hepsi, yapilan) = (liste.len(), liste.iter().filter(|i| i["tamamlandi"] == true).count());
        satirlar.push(match yapilan {
            n if n == hepsi => tr("Bugünün bütün işleri tamamlandı ({b}/{b}). Eline sağlık!").to_owned(),
            0 => tr("Bugünün {b} işi açık; yaptıklarını işaretlemeyi unutma.").to_owned(),
            n => tr("Bugünün işlerinden {a}/{b} tamamlandı.").replace("{a}", &n.to_string()),
        }.replace("{b}", &hepsi.to_string()));
    }
    if ozet["gun_kapandi"] != true && ozet["ozet"]["aciklanmamis_sn"].as_u64().unwrap_or(0) >= 600 {
        satirlar.push(tr("Açıklanmamış süren var; akşam raporunda açıklayabilirsin.").to_owned());
    }
    (!satirlar.is_empty()).then(|| satirlar.join("\n"))
}

/// Toplantının başladığı saat (yerel, Ayarlar'daki saat biçimiyle) ve Türkçe ayrılma eki: "10:05" + "'ten".
pub fn since(bas: DateTime<Utc>) -> (String, &'static str) {
    let yerel = bas.with_timezone(&Local);
    // 12 saatte metin "AM/PM" ile biter ("ey-em", "pi-em"): 'den.
    let ek = if twelve_hour() { "'den" } else { ablative(yerel.hour(), yerel.minute()) };
    (yerel.format(time_format()).to_string(), ek)
}

/// Saatin okunuşuna göre ayrılma eki: okunan son sözcük dakikanın (yoksa saatin) son sözcüğüdür
/// ("10:05" beşten, "10:30" otuzdan, "9:00" dokuzdan, "13:00" on üçten).
fn ablative(saat: u32, dakika: u32) -> &'static str {
    let n = if dakika > 0 { dakika } else { saat };
    let son = match (n % 10, n / 10) {
        (0, 0) => "sıfır",
        (0, 1) => "on",
        (0, 2) => "yirmi",
        (0, 3) => "otuz",
        (0, 4) => "kırk",
        (0, _) => "elli",
        (1, _) => "bir",
        (2, _) => "iki",
        (3, _) => "üç",
        (4, _) => "dört",
        (5, _) => "beş",
        (6, _) => "altı",
        (7, _) => "yedi",
        (8, _) => "sekiz",
        _ => "dokuz",
    };
    // Sert ünsüzle bitiyorsa -t-, son ünlü kalınsa -an.
    let sert = son.ends_with(['ç', 'f', 'h', 'k', 'p', 's', 'ş', 't']);
    let kalin = son.chars().rev().find(|c| "aeıioöuü".contains(*c)).is_some_and(|c| "aıou".contains(c));
    match (sert, kalin) {
        (true, true) => "'tan",
        (true, false) => "'ten",
        (false, true) => "'dan",
        (false, false) => "'den",
    }
}

/// Uzun metni kısaltır (karakter sayısı; sonda "…").
pub fn clip(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_owned();
    }
    let mut out: String = s.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Tepsi menüsü (iki platform aynı satırları çizer).
pub fn menu_entries(v: &View, baslik: &str, ayrinti: Option<&str>) -> Vec<MenuEntry> {
    let item = |id, label: String, enabled| MenuEntry::Item { id, label, enabled };
    let connected = v.status.is_some() && v.kapaniyor.is_none();
    let mut m = vec![item("durum", baslik.to_owned(), false)];
    if let Some(a) = ayrinti {
        m.push(item("ayrinti", clip(a, 90), false));
    }
    // SyncHUB bu hesapta kapalı: çalışanın hiçbir verisi ve penceresi yok; yalnızca açma ve çıkış.
    if let Some(s) = v.status.as_ref().filter(|s| s.hesap_kapali && v.kapaniyor.is_none()) {
        let ac = match &s.giris {
            Some(g) => tr("Giriş sayfasını aç… (kod {kod})").replace("{kod}", &g.kod),
            None => tr("Bu hesapta SyncHUB'ı aç…").to_owned(),
        };
        m.extend([
            MenuEntry::Separator,
            item("hesap_ac", ac, true),
            MenuEntry::Separator,
            item("hakkinda", tr("SyncHUB hakkında").to_owned(), true),
            item("cikis", tr("Çıkış").to_owned(), true),
        ]);
        return m;
    }
    if v.status.is_none()
        && let Some(kod) = v.kayit.as_ref().and_then(|k| k.kod.as_deref())
    {
        let label = if kod.is_empty() { tr("Bu bilgisayarı kaydet…").to_owned() } else { tr("Bu bilgisayarı kaydet… (kod {kod})").replace("{kod}", kod) };
        m.push(item("kayit", label, true));
    }
    if let Some(g) = v.status.as_ref().and_then(|s| s.giris.as_ref()) {
        m.push(item("giris", tr("Yeniden giriş yap… (kod {kod})").replace("{kod}", &g.kod), true));
    }
    if let Some(surum) = v.status.as_ref().and_then(|s| s.guncelleme.as_deref()) {
        m.push(item("guncelle", tr("Şimdi güncelle (sürüm {surum})").replace("{surum}", surum), true));
    }
    m.push(MenuEntry::Separator);
    m.push(item("panel", tr("Bugünüm…").to_owned(), true));
    if can_start_day(v.status.as_ref()) {
        m.push(item("basla", tr("Güne başla").to_owned(), true));
    } else if can_pause(v.status.as_ref()) {
        m.push(item("duraklat", tr("Takibi duraklat").to_owned(), connected));
    }
    let toplanti = tr(if v.toplanti.is_some() { "Toplantıdan çıktım" } else { "Toplantıya giriyorum…" });
    m.extend([
        item("toplanti", toplanti.to_owned(), connected),
        item("plan", tr("Sabah planı…").to_owned(), connected),
        item("rapor", tr("Akşam raporu / Günü kapat…").to_owned(), connected),
        item("saha", tr("Saha bildirimi…").to_owned(), connected),
        item("izin", tr("İzin talebi…").to_owned(), connected),
        MenuEntry::Separator,
        item("hesap", tr("Hesabım…").to_owned(), true),
        // Ajana ulaşılamasa da açılır: gönderemezse pencere bunu açıkça söyler.
        item("sorun", tr("Sorun bildir…").to_owned(), true),
        item("hakkinda", tr("SyncHUB hakkında").to_owned(), true),
    ]);
    // Mesai penceresinde "Çıkış" yoktur.
    if can_quit(v.status.as_ref()) {
        m.push(item("cikis", tr("Çıkış").to_owned(), true));
    }
    m
}

/// Menü satırının tepsi komutu ("kayit" Windows'ta tepsinin kendisinde işlenir).
pub fn command(id: &str) -> Option<TrayCommand> {
    Some(match id {
        "panel" => TrayCommand::Panel(None),
        "basla" => TrayCommand::StartDay,
        "duraklat" => TrayCommand::Pause,
        "toplanti" => TrayCommand::ToggleMeeting,
        "plan" => TrayCommand::Plan,
        "rapor" => TrayCommand::Report,
        "saha" => TrayCommand::FieldDay,
        "izin" => TrayCommand::OpenWindow("izin"),
        "hesap" => TrayCommand::OpenWindow("hesap"),
        "sorun" => TrayCommand::OpenWindow("sorun"),
        "hakkinda" => TrayCommand::OpenWindow("hakkinda"),
        "giris" => TrayCommand::Relogin,
        "hesap_ac" => TrayCommand::OpenAccount,
        "guncelle" => TrayCommand::UpdateNow,
        "cikis" => TrayCommand::Quit,
        _ => return None,
    })
}

/// Ana penceredeki ("Bugünüm") sekmeler: `durum.html`deki `data-sekme` adları.
pub const TABS: [&str; 7] = ["bugun", "gecmis", "toplantilar", "izinler", "onaylar", "takdir", "ayarlar"];

pub fn is_tab(ad: &str) -> bool {
    TABS.contains(&ad)
}

/// Bildirime tıklayınca açılacak sekme: bildirimin bağlantısındaki ekrana (yoksa türüne) göre.
/// Toplantılar → Toplantılar; izinler → İzinler; geçmiş ve düzeltmeler → Geçmiş; onay kuyruğu → Onaylar;
/// kupa ve Başarı Puanı → Takdir; gerisi (görev, soru, açık görev) → Bugün.
pub fn tab_for(ekran: Option<&str>, tur: Option<&str>) -> &'static str {
    let ekran = ekran.unwrap_or_default().to_ascii_lowercase();
    let tur = tur.unwrap_or_default().to_ascii_lowercase();
    let ya = |onek: &str| ekran.starts_with(onek) || (ekran.is_empty() && tur.starts_with(onek));
    if ya("toplanti") {
        "toplantilar"
    } else if ya("izin") {
        "izinler"
    } else if ya("gecmis") || ya("duzeltme") {
        "gecmis"
    } else if ya("onaylar") {
        "onaylar"
    } else if ya("takdir") || ya("basari") {
        "takdir"
    } else {
        "bugun"
    }
}

/// Kayıt yapılmıyorken (mesai dışı, günü kapattıktan sonra) "Güne başla" gösterilir; şirket ve kişisel
/// cihazda aynı (9 Aralık 2026).
pub fn can_start_day(status: Option<&Status>) -> bool {
    status.is_some_and(|s| !s.hesap_kapali && !s.toplaniyor)
}

/// The person may pause tracking while events are being collected; "Güne başla" resumes it.
pub fn can_pause(status: Option<&Status>) -> bool {
    status.is_some_and(|s| !s.hesap_kapali && s.toplaniyor)
}

/// "Çıkış" yalnızca mesai penceresi dışında vardır: mesai içinde tepsi kapatılamaz, kapatılırsa
/// yeniden açılır (Windows'ta ajan servisi, Linux'ta systemd kullanıcı birimi).
pub fn can_quit(status: Option<&Status>) -> bool {
    !status.is_some_and(|s| s.mesaide)
}

/// Tepsi simgesinin boyutları (piksel).
#[cfg_attr(windows, allow(dead_code))] // Windows tek boyut (32) kullanır.
pub const ICON_SIZES: [u32; 3] = [22, 32, 48];

/// SyncHUB işareti, RGBA (`assets/simgeler.sh` üretir). Kayıt yapılmıyorsa gri (şartname: toplama
/// durumu her zaman görünür). Yalnızca `ICON_SIZES` boyutları vardır.
pub fn logo_rgba(size: u32, active: bool) -> &'static [u8] {
    match (size, active) {
        (22, true) => include_bytes!("../icons/isaret-22.rgba"),
        (22, false) => include_bytes!("../icons/isaret-gri-22.rgba"),
        (48, true) => include_bytes!("../icons/isaret-48.rgba"),
        (48, false) => include_bytes!("../icons/isaret-gri-48.rgba"),
        (_, true) => include_bytes!("../icons/isaret-32.rgba"),
        (_, false) => include_bytes!("../icons/isaret-gri-32.rgba"),
    }
}

#[cfg(test)]
mod tests {
    use gtts_agent_core::ipc::Login;

    use super::*;

    fn status() -> Status {
        Status {
            surum: 2,
            device_id: uuid::Uuid::nil(),
            sahiplik: "SIRKET".into(),
            toplaniyor: true,
            bosta_esigi_sn: 900,
            sunucuya_bagli: true,
            mesaide: true,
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

    fn view(s: Status) -> View {
        View { status: Some(s), ..View::default() }
    }

    #[test]
    fn gun_ozeti_metni() {
        use serde_json::json;
        let is = |t: bool| json!({ "baslik": "x", "tamamlandi": t });
        let bos = json!({ "ozet": { "aciklanmamis_sn": 0 }, "gun_kapandi": false });
        let acik = json!({ "ozet": { "net_calisma_sn": 27720, "aciklanmamis_sn": 1500 }, "gun_kapandi": false });
        assert_eq!(
            day_summary_text(&json!({ "isler": [is(true), is(false), is(true)] }), &acik).as_deref(),
            Some("Bugünün işlerinden 2/3 tamamlandı.\nAçıklanmamış süren var; akşam raporunda açıklayabilirsin.")
        );
        assert_eq!(
            day_summary_text(&json!({ "isler": [is(true), is(true)] }), &bos).as_deref(),
            Some("Bugünün bütün işleri tamamlandı (2/2). Eline sağlık!")
        );
        assert_eq!(
            day_summary_text(&json!({ "isler": [is(false)] }), &bos).as_deref(),
            Some("Bugünün 1 işi açık; yaptıklarını işaretlemeyi unutma.")
        );
        // Gün raporla kapandıysa açıklanmamış süre hatırlatılmaz; iş de yoksa bildirim çıkmaz.
        let kapali = json!({ "ozet": { "aciklanmamis_sn": 1500 }, "gun_kapandi": true });
        assert!(day_summary_text(&json!({ "isler": [] }), &kapali).is_none());
    }

    #[test]
    fn guncelleme_menude() {
        assert!(!render(&view(status())).menu.iter().any(|e| matches!(e, MenuEntry::Item { id: "guncelle", .. })));
        let r = render(&view(Status { guncelleme: Some("0.1.160".into()), ..status() }));
        assert!(r.menu.contains(&MenuEntry::Item { id: "guncelle", label: "Şimdi güncelle (sürüm 0.1.160)".into(), enabled: true }));
        assert!(matches!(command("guncelle"), Some(TrayCommand::UpdateNow)));
    }

    #[test]
    fn kapali_hesapta_yalnizca_acma_ve_cikis() {
        let kapali = Status { hesap_kapali: true, toplaniyor: false, mesaide: false, ..status() };
        let r = render(&view(kapali.clone()));
        assert_eq!(r.baslik, "SyncHUB: bu hesapta kapalı");
        assert!(r.ayrinti.as_deref().is_some_and(|a| a.starts_with("Bu bilgisayar başka bir hesapla kaydedildi")));
        assert!(!r.renkli);
        let ids: Vec<_> = r.menu.iter().filter_map(|m| if let MenuEntry::Item { id, .. } = m { Some(*id) } else { None }).collect();
        assert_eq!(ids, ["durum", "ayrinti", "hesap_ac", "hakkinda", "cikis"]);
        assert!(matches!(command("hesap_ac"), Some(TrayCommand::OpenAccount)));

        // Giriş kodu geldi: menü ve ayrıntı kodu gösterir.
        let g = Login { adres: "https://crm/cihaz?kod=AB-CD".into(), kod: "AB-CD".into(), bitis: chrono::Utc::now() };
        let r = render(&view(Status { giris: Some(g), ..kapali.clone() }));
        assert_eq!(r.ayrinti.as_deref(), Some("Açılan sayfada bilgisayarın sahibi giriş yapmalı (kod AB-CD)."));
        assert!(r.menu.contains(&MenuEntry::Item { id: "hesap_ac", label: "Giriş sayfasını aç… (kod AB-CD)".into(), enabled: true }));

        // Başka çalışan giriş yaptı: sunucunun nedeni gösterilir.
        let r = render(&view(Status { sorun: Some("Giriş yaptığın hesap bu bilgisayarın sahibine ait değil.".into()), ..kapali }));
        assert_eq!(r.ayrinti.as_deref(), Some("Giriş yaptığın hesap bu bilgisayarın sahibine ait değil."));
    }

    // Genel dil bayrağı değiştirilmez: testler paralel koşar (hatırlatma testi Türkçe bekler).
    #[test]
    fn tepsi_cevirisi() {
        assert_eq!(translate(false, "Sabah planı…"), "Sabah planı…");
        assert_eq!(translate(true, "Sabah planı…"), "Morning plan…");
        assert_eq!(translate(true, "SyncHUB: servis çalışmıyor"), "SyncHUB: service is not running");
        assert_eq!(translate(true, "sözlükte yok"), "sözlükte yok");
    }

    #[test]
    fn baglanti_yokken_durum() {
        let v = View::default();
        assert_eq!(status_lines(&v).0, "SyncHUB: bağlanılıyor…");
        assert_eq!(status_lines(&View { servis_yok: true, ..View::default() }).0, "SyncHUB: servis çalışmıyor");
        let kayitsiz = View { kayit: Some(Registration { kod: None, hata: Some("Kayıt tamamlanamadı: x".into()) }), ..View::default() };
        assert_eq!(status_lines(&kayitsiz), ("SyncHUB: bu bilgisayar henüz kaydedilmedi".into(), Some("Kayıt tamamlanamadı: x".into())));
        // Kayıtsızken kod yoksa "kaydet" satırı yok; hata satırı var.
        let menu = render(&kayitsiz).menu;
        assert!(!menu.iter().any(|e| matches!(e, MenuEntry::Item { id: "kayit", .. })));
        assert!(menu.iter().any(|e| matches!(e, MenuEntry::Item { id: "ayrinti", label, .. } if label == "Kayıt tamamlanamadı: x")));
        let kodlu = View { kayit: Some(Registration { kod: Some("ABCD-EFGH".into()), hata: None }), ..View::default() };
        assert!(render(&kodlu).menu.contains(&MenuEntry::Item { id: "kayit", label: "Bu bilgisayarı kaydet… (kod ABCD-EFGH)".into(), enabled: true }));
    }

    #[test]
    fn durum_onceligi() {
        let giris = Login { adres: "https://crm.test/device?kod=AB".into(), kod: "AB-CD".into(), bitis: Utc::now() };
        let mut s = Status {
            giris: Some(giris),
            sorun: Some("Token başka bir çalışana ait".into()),
            sunucuya_bagli: false,
            bekleyen: 12,
            saat_farki_sn: Some(400),
            ..status()
        };
        let menu = render(&view(s.clone())).menu;
        assert!(menu.contains(&MenuEntry::Item { id: "giris", label: "Yeniden giriş yap… (kod AB-CD)".into(), enabled: true }));
        assert_eq!(status_lines(&view(s.clone())).0, "SyncHUB: yeniden giriş gerekli");
        s.giris = None;
        assert_eq!(status_lines(&view(s.clone())), ("SyncHUB: kayıtlar gönderilemiyor".into(), Some("Token başka bir çalışana ait".into())));
        s.sorun = None;
        assert_eq!(status_lines(&view(s.clone())).0, "SyncHUB: çevrimdışı, 12 kayıt bekliyor");
        s.bekleyen = 250;
        assert_eq!(status_lines(&view(s.clone())).0, "SyncHUB: çevrimdışı, 100+ kayıt bekliyor");
        s.bekleyen = 0;
        assert_eq!(status_lines(&view(s.clone())).0, "SyncHUB: çevrimdışı");
        s.sunucuya_bagli = true;
        assert_eq!(status_lines(&view(s.clone())).0, "SyncHUB: bilgisayarın saati 7 dk ileri; saati düzelt");
        s.saat_farki_sn = Some(-3 * 3600 - 5 * 60);
        assert_eq!(status_lines(&view(s.clone())).0, "SyncHUB: bilgisayarın saati 3 sa 5 dk geri; saati düzelt");
        s.saat_farki_sn = None;
        assert_eq!(status_lines(&view(s.clone())).0, "SyncHUB: kayıt yapılıyor");
        s.toplaniyor = false;
        assert_eq!(status_lines(&view(s.clone())).0, "SyncHUB: şu an kayıt yapılmıyor");
        // Şirket bilgisayarında da mesai dışında "Güne başla" vardır.
        assert!(render(&view(s.clone())).menu.contains(&MenuEntry::Item { id: "basla", label: "Güne başla".into(), enabled: true }));
        assert!(!can_pause(Some(&s)), "zaten kayıt yapılmıyor");
        s.toplaniyor = true;
        assert!(render(&view(s.clone())).menu.contains(&MenuEntry::Item { id: "duraklat", label: "Takibi duraklat".into(), enabled: true }));
        assert!(!can_start_day(Some(&s)));
        let kapaniyor = View { kapaniyor: Some(CloseReason::DevreDisi), ..view(s) };
        assert_eq!(status_lines(&kapaniyor).0, "SyncHUB bu bilgisayarda durduruldu");
    }

    #[test]
    fn toplanti_ipucu_ve_menu() {
        let bas = Local::now().with_hour(10).and_then(|t| t.with_minute(5)).unwrap().with_timezone(&Utc);
        let v = View { toplanti: Some(bas), ..view(status()) };
        assert_eq!(status_lines(&v).0, "SyncHUB: toplantıdasın (10:05'ten beri)");
        let r = render(&v);
        assert!(r.menu.contains(&MenuEntry::Item { id: "toplanti", label: "Toplantıdan çıktım".into(), enabled: true }));
        assert!(render(&view(status())).menu.contains(&MenuEntry::Item { id: "toplanti", label: "Toplantıya giriyorum…".into(), enabled: true }));
    }

    #[test]
    fn ayrilma_eki() {
        for ((sa, dk), ek) in [
            ((10, 5), "'ten"),
            ((10, 30), "'dan"),
            ((10, 40), "'tan"),
            ((10, 20), "'den"),
            ((9, 0), "'dan"),
            ((13, 0), "'ten"),
            ((10, 0), "'dan"),
            ((11, 0), "'den"),
            ((16, 0), "'dan"),
            ((0, 0), "'dan"),
            ((14, 4), "'ten"),
            ((14, 50), "'den"),
        ] {
            assert_eq!(ablative(sa, dk), ek, "{sa}:{dk:02}");
        }
    }

    #[test]
    fn yalnizca_gorunen_degisince_yeniden_cizilir() {
        // Çevrimiçiyken bekleyen kayıt sayısı görünmez: çizim aynı kalır (menü yeniden kurulmaz).
        let a = render(&view(Status { bekleyen: 3, ..status() }));
        let b = render(&view(Status { bekleyen: 40, ..status() }));
        assert_eq!(a, b);
        // Çevrimdışıyken 100'ü geçince sayı "100+"te kalır.
        let c = render(&view(Status { sunucuya_bagli: false, bekleyen: 150, ..status() }));
        let d = render(&view(Status { sunucuya_bagli: false, bekleyen: 4000, ..status() }));
        assert_eq!(c, d);
    }

    #[test]
    fn sorun_bildir_baglanti_yokken_de_acik() {
        let menu = render(&View::default()).menu;
        assert!(menu.contains(&MenuEntry::Item { id: "sorun", label: "Sorun bildir…".into(), enabled: true }));
        assert!(menu.contains(&MenuEntry::Item { id: "plan", label: "Sabah planı…".into(), enabled: false }));
    }

    #[test]
    fn bildirim_sekmesi() {
        assert_eq!(tab_for(Some("toplantilar"), Some("TOPLANTI")), "toplantilar");
        assert_eq!(tab_for(None, Some("TOPLANTI")), "toplantilar");
        assert_eq!(tab_for(Some("izin-talepleri"), None), "izinler");
        assert_eq!(tab_for(None, Some("IZIN_ONAY")), "izinler");
        assert_eq!(tab_for(Some("gecmis"), None), "gecmis");
        assert_eq!(tab_for(Some("duzeltmeler"), None), "gecmis");
        assert_eq!(tab_for(None, Some("DUZELTME")), "gecmis");
        assert_eq!(tab_for(Some("onaylar"), None), "onaylar");
        assert_eq!(tab_for(Some("takdir"), None), "takdir");
        assert_eq!(tab_for(Some("basari"), None), "takdir");
        assert_eq!(tab_for(Some("soru-sor"), None), "bugun");
        assert_eq!(tab_for(Some("istisnalar"), Some("ISTISNA")), "bugun");
        assert_eq!(tab_for(Some("gorevler"), Some("TOPLANTI")), "bugun", "ekran türden önce gelir");
        assert_eq!(tab_for(None, None), "bugun");
        assert!(TABS.iter().all(|t| is_tab(t)));
        assert!(!is_tab("x"));
    }

    #[test]
    fn kisaltma() {
        assert_eq!(clip("kısa", 10), "kısa");
        assert_eq!(clip("çok uzun bir metin", 8), "çok uzu…");
    }

    #[test]
    fn simge_boyutu_ve_renk() {
        for n in ICON_SIZES {
            for active in [true, false] {
                assert_eq!(logo_rgba(n, active).len(), (n * n * 4) as usize, "{n} {active}");
            }
        }
        let px = |active: bool| {
            let d = logo_rgba(48, active);
            let i = ((24 * 48 + 24) * 4) as usize; // dikey çubuğun ortası
            [d[i], d[i + 1], d[i + 2], d[i + 3]]
        };
        assert_eq!(&logo_rgba(32, true)[0..4], &[0, 0, 0, 0]); // köşe saydam
        assert_eq!(px(true)[3], 255);
        let (renkli, gri) = (px(true), px(false));
        assert!(renkli[1] > renkli[0] + 80, "yeşil: {renkli:?}");
        assert!(gri[0].abs_diff(gri[1]) < 30 && gri[1].abs_diff(gri[2]) < 40, "gri: {gri:?}");
    }
}
