//! Tepsinin platformdan bağımsız parçaları: durum metni ve saat simgesi.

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

/// Saat simgesi, RGBA. Kayıt yapılmıyorsa gri (şartname: toplama durumu her zaman görünür).
pub fn clock_rgba(size: u32, active: bool) -> Vec<u8> {
    let (r, g, b) = if active { (37u8, 99u8, 235u8) } else { (148, 163, 184) };
    let c = (size as f32 - 1.0) / 2.0;
    let radius = size as f32 / 2.0 - 1.0;
    let hand = (size / 12).max(1) as f32 / 2.0;
    let mut data = Vec::with_capacity((size * size * 4) as usize);
    for y in 0..size {
        for x in 0..size {
            let (dx, dy) = (x as f32 - c, y as f32 - c);
            let inside = dx * dx + dy * dy <= radius * radius;
            // Akrep yukarı, yelkovan sağa.
            let on_hand = (dx.abs() <= hand && dy <= 0.0 && -dy <= radius * 0.55) || (dy.abs() <= hand && dx >= 0.0 && dx <= radius * 0.45);
            data.extend_from_slice(&match (inside, on_hand) {
                (true, true) => [255, 255, 255, 255],
                (true, false) => [r, g, b, 255],
                _ => [0, 0, 0, 0],
            });
        }
    }
    data
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn simge_boyutu_ve_renk() {
        let icon = clock_rgba(32, true);
        assert_eq!(icon.len(), 32 * 32 * 4);
        assert_eq!(&icon[0..4], &[0, 0, 0, 0]); // köşe saydam
        let i = ((16 * 32 + 6) * 4) as usize;
        assert_eq!(&icon[i..i + 4], &[37, 99, 235, 255]);
        assert_eq!(&clock_rgba(32, false)[i..i + 4], &[148, 163, 184, 255]);
    }
}
