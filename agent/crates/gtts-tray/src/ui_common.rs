//! Tepsinin platformdan bağımsız parçaları: durum metni, dil ve logo simgesi.

use std::sync::atomic::{AtomicBool, Ordering};

use gtts_agent_core::ipc::Status;

/// Ayarlar'da dil İngilizce mi (sunucudaki tercih; tepsi dakikada bir okur).
static ENGLISH: AtomicBool = AtomicBool::new(false);

/// Dili değiştirir; değiştiyse true (menü yeniden çizilmeli).
pub fn set_english(on: bool) -> bool {
    ENGLISH.swap(on, Ordering::Relaxed) != on
}

pub fn english() -> bool {
    ENGLISH.load(Ordering::Relaxed)
}

/// Ayarlar'da 12 saat sistemi mi (hatırlatma bildirimindeki saatler).
static TWELVE_HOUR: AtomicBool = AtomicBool::new(false);

pub fn set_twelve_hour(on: bool) -> bool {
    TWELVE_HOUR.swap(on, Ordering::Relaxed) != on
}

pub fn twelve_hour() -> bool {
    TWELVE_HOUR.load(Ordering::Relaxed)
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
        "GTTS: ajan servisi çalışmıyor" => "GTTS: agent service is not running",
        "GTTS: şu an kayıt yapılmıyor" => "GTTS: not recording",
        "GTTS: çevrimdışı, kayıtlar bekliyor" => "GTTS: offline, records are waiting",
        "GTTS: kayıt yapılıyor" => "GTTS: recording",
        "Bugünüm…" => "My day…",
        "Güne başla" => "Start the day",
        "Toplantı bitti" => "Meeting ended",
        "Toplantıya giriyorum…" => "Entering a meeting…",
        "Sabah planı…" => "Morning plan…",
        "Akşam raporu / Günü kapat…" => "Evening report / Close the day…",
        "Saha bildirimi…" => "Field report…",
        "İzin talebi…" => "Leave request…",
        "Hesabım…" => "My account…",
        "Sorun bildir…" => "Report a problem…",
        "GTTS hakkında" => "About GTTS",
        "Çıkış" => "Quit",
        "GTTS bu bilgisayarda durduruldu" => "GTTS has been stopped on this computer",
        "Yönetici bu cihazı devre dışı bıraktı; kayıt yapılmıyor. Yeniden etkinleştirilirse GTTS kendiliğinden devam eder." => {
            "An administrator disabled this device; nothing is being recorded. GTTS resumes by itself if it is re-enabled."
        }
        "GTTS bu bilgisayardan kaldırıldı" => "GTTS has been removed from this computer",
        "Yönetici bu cihazın kaydını sildi; bu bilgisayardaki GTTS kimliği silindi ve kayıt durdu." => {
            "An administrator deleted this device; the GTTS identity on this computer was erased and recording stopped."
        }
        "GTTS: bu bilgisayar kayıtlı değil" => "GTTS: this computer is not registered",
        "Bu bilgisayarı kaydet… (kod {kod})" => "Register this computer… (code {kod})",
        "GTTS: bu bilgisayarı kaydedin" => "GTTS: register this computer",
        "Açılan sayfada şirket e-postanız ve şifrenizle giriş yapın. Sayfa açılmadıysa GTTS simgesine sağ tıklayıp \"Bu bilgisayarı kaydet\"i seçin." => {
            "Sign in with your company e-mail and password on the page that opened. If no page opened, right-click the GTTS icon and choose \"Register this computer\"."
        }
        "Toplantı" => "Meeting",
        "{dk} dk sonra toplantı: {baslik}" => "Meeting in {dk} min: {baslik}",
        "{bas}–{bit} · düzenleyen {ad}" => "{bas}–{bit} · organizer {ad}",
        "GTTS kapatıldı" => "GTTS has been closed",
        "Mesai başlayınca ({zaman}) kendiliğinden yeniden açılır." => "It reopens by itself when working hours start ({zaman}).",
        _ => metin,
    }
}

pub fn status_text(status: Option<&Status>) -> &'static str {
    tr(match status {
        None => "GTTS: ajan servisi çalışmıyor",
        Some(s) if !s.toplaniyor => "GTTS: şu an kayıt yapılmıyor",
        Some(s) if !s.sunucuya_bagli => "GTTS: çevrimdışı, kayıtlar bekliyor",
        Some(_) => "GTTS: kayıt yapılıyor",
    })
}

/// Kişisel cihazda kayıt yapılmıyorken (mesai dışı, günü kapattıktan sonra) "Güne başla" gösterilir.
pub fn can_start_day(status: Option<&Status>) -> bool {
    status.is_some_and(|s| s.sahiplik == "KISISEL" && !s.toplaniyor)
}

/// "Çıkış" yalnızca mesai penceresi dışında vardır: mesai içinde tepsi kapatılamaz, kapatılırsa
/// yeniden açılır (Windows'ta ajan servisi, Linux'ta systemd kullanıcı birimi).
pub fn can_quit(status: Option<&Status>) -> bool {
    !status.is_some_and(|s| s.mesaide)
}

/// Tepsi simgesinin boyutları (piksel).
#[cfg_attr(windows, allow(dead_code))] // Windows tek boyut (32) kullanır.
pub const ICON_SIZES: [u32; 3] = [22, 32, 48];

/// GTTS işareti, RGBA (`assets/simgeler.sh` üretir). Kayıt yapılmıyorsa gri (şartname: toplama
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
    use super::*;

    // Genel dil bayrağı değiştirilmez: testler paralel koşar (hatırlatma testi Türkçe bekler).
    #[test]
    fn tepsi_cevirisi() {
        assert_eq!(translate(false, "Sabah planı…"), "Sabah planı…");
        assert_eq!(translate(true, "Sabah planı…"), "Morning plan…");
        assert_eq!(translate(true, "GTTS: ajan servisi çalışmıyor"), "GTTS: agent service is not running");
        assert_eq!(translate(true, "sözlükte yok"), "sözlükte yok");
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
