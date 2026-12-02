//! Tepsinin platformdan bağımsız parçaları: durum metni ve logo simgesi.

use gtts_agent_core::ipc::Status;

pub fn status_text(status: Option<&Status>) -> &'static str {
    match status {
        None => "GTTS: ajan servisi çalışmıyor",
        Some(s) if !s.toplaniyor => "GTTS: şu an kayıt yapılmıyor",
        Some(s) if !s.sunucuya_bagli => "GTTS: çevrimdışı, kayıtlar bekliyor",
        Some(_) => "GTTS: kayıt yapılıyor",
    }
}

/// Kişisel cihazda kayıt yapılmıyorken (mesai dışı, günü kapattıktan sonra) "Güne başla" gösterilir.
pub fn can_start_day(status: Option<&Status>) -> bool {
    status.is_some_and(|s| s.sahiplik == "KISISEL" && !s.toplaniyor)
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
