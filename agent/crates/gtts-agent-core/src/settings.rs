//! `GET /agent/config` sözleşmesi (`packages/api/src/agent.ts` → AgentConfigResponse) ve
//! "şu an olay toplanabilir mi" kuralı.
//!
//! Toplama pencerelerini sunucu hesaplar (mesai ± süre, tatil ve izin günleri hariç); ajan saat
//! dilimi ya da tatil bilmez, yalnızca anları karşılaştırır. 9 Aralık 2026'dan beri şirket cihazı da
//! mesai dışında izlenmez: sunucu ona da pencere gönderir. Ayar süresi geçtiyse (uzun süre çevrimdışı)
//! olay toplanmaz: mahremiyet tarafında kalınır.

use chrono::{DateTime, FixedOffset, Utc};
use serde::{Deserialize, Serialize};

use crate::register::Ownership;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Window {
    pub baslangic: DateTime<FixedOffset>,
    pub bitis: DateTime<FixedOffset>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentSettings {
    pub bosta_esigi_sn: u32,
    pub heartbeat_sn: u32,
    pub saat_dilimi: String,
    pub sahiplik: Ownership,
    /// Toplama aralıkları (her cihazda); `None` yalnızca eski sunucuda şirket cihazı için: sınır yok.
    pub toplama_pencereleri: Option<Vec<Window>>,
    /// Mesai pencereleri (her cihazda): bu aralıklarda tepside "Çıkış" yoktur ve kapatılan tepsi yeniden
    /// açılır. Eski sunucu göndermezse boştur: Çıkış her zaman serbest kalır.
    #[serde(default)]
    pub mesai_pencereleri: Vec<Window>,
    pub gecerlilik_bitis: DateTime<FixedOffset>,
}

/// Şu an mesai penceresinde mi (ayar yoksa hayır).
pub fn in_work_window(settings: Option<&AgentSettings>, now: DateTime<Utc>) -> bool {
    settings.is_some_and(|s| s.mesai_pencereleri.iter().any(|w| w.baslangic <= now && now < w.bitis))
}

/// `now`dan sonra başlayan ilk mesai penceresinin başlangıcı.
pub fn next_work_window(settings: Option<&AgentSettings>, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    settings?.mesai_pencereleri.iter().map(|w| w.baslangic.to_utc()).filter(|b| *b > now).min()
}

/// Şu an olay toplanabilir mi. Sunucudan ayar hiç alınamadıysa kayıttaki sahiplik (`registered`) karar
/// verir: şirket cihazı toplar (sunucu pencere dışını zaten kaydetmez), kişisel cihaz toplamaz.
pub fn collecting(registered: Ownership, settings: Option<&AgentSettings>, now: DateTime<Utc>) -> bool {
    let Some(s) = settings else { return registered == Ownership::Sirket };
    match &s.toplama_pencereleri {
        // Eski sunucu şirket cihazına pencere göndermez: sınır yoktur.
        None => s.sahiplik == Ownership::Sirket || now <= s.gecerlilik_bitis,
        Some(windows) => now <= s.gecerlilik_bitis && windows.iter().any(|w| w.baslangic <= now && now < w.bitis),
    }
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    fn at(h: u32, m: u32) -> DateTime<Utc> {
        // 2026-12-01, İstanbul saatiyle h:m (UTC+3).
        Utc.with_ymd_and_hms(2026, 12, 1, h, m, 0).unwrap() - chrono::TimeDelta::hours(3)
    }

    fn personal(windows: Option<Vec<Window>>) -> AgentSettings {
        AgentSettings {
            bosta_esigi_sn: 900,
            heartbeat_sn: 300,
            saat_dilimi: "Europe/Istanbul".into(),
            sahiplik: Ownership::Kisisel,
            toplama_pencereleri: windows,
            mesai_pencereleri: vec![window()],
            gecerlilik_bitis: (at(23, 0) + chrono::TimeDelta::days(3)).fixed_offset(),
        }
    }

    fn window() -> Window {
        Window { baslangic: at(8, 0).fixed_offset(), bitis: at(20, 0).fixed_offset() }
    }

    #[test]
    fn sirket_cihazi_da_yalnizca_pencerede_toplar() {
        let mut s = personal(Some(vec![window()]));
        s.sahiplik = Ownership::Sirket;
        assert!(collecting(Ownership::Sirket, Some(&s), at(10, 0)));
        assert!(!collecting(Ownership::Sirket, Some(&s), at(3, 0)));
        assert!(!collecting(Ownership::Sirket, Some(&s), at(20, 0)));
        // Ayar henüz alınmadıysa toplar (sunucu pencere dışını kaydetmez); eski sunucu pencere göndermez.
        assert!(collecting(Ownership::Sirket, None, at(3, 0)));
        s.toplama_pencereleri = None;
        assert!(collecting(Ownership::Sirket, Some(&s), at(3, 0)));
    }

    #[test]
    fn kisisel_cihaz_yalnizca_pencerede_toplar() {
        let s = personal(Some(vec![window()]));
        assert!(collecting(Ownership::Kisisel, Some(&s), at(8, 0)));
        assert!(collecting(Ownership::Kisisel, Some(&s), at(19, 59)));
        assert!(!collecting(Ownership::Kisisel, Some(&s), at(20, 0)));
        assert!(!collecting(Ownership::Kisisel, Some(&s), at(7, 59)));
    }

    #[test]
    fn kisisel_cihaz_ayar_yoksa_ya_da_eskiyse_toplamaz() {
        assert!(!collecting(Ownership::Kisisel, None, at(10, 0)));
        let mut s = personal(Some(vec![window()]));
        s.gecerlilik_bitis = at(9, 0).fixed_offset();
        assert!(!collecting(Ownership::Kisisel, Some(&s), at(10, 0)));
    }

    #[test]
    fn sunucudaki_sahiplik_kayittakini_gecer() {
        let mut s = personal(None);
        s.sahiplik = Ownership::Sirket;
        s.gecerlilik_bitis = at(1, 0).fixed_offset();
        assert!(collecting(Ownership::Kisisel, Some(&s), at(3, 0)));
    }

    #[test]
    fn sunucu_yanitini_okur() {
        let body = r#"{"bosta_esigi_sn":900,"heartbeat_sn":300,"saat_dilimi":"Europe/Istanbul",
            "mesai":{"baslangic":"09:00","bitis":"18:00"},"calisma_gunleri":[1,2,3,4,5],"ogle_arasi":null,
            "sahiplik":"KISISEL","toplama_pencereleri":[{"baslangic":"2026-12-01T05:00:00.000Z","bitis":"2026-12-01T17:00:00.000Z"}],
            "gecerlilik_bitis":"2026-12-04T10:00:00.000Z"}"#;
        let s: AgentSettings = serde_json::from_str(body).unwrap();
        assert_eq!(s.toplama_pencereleri.unwrap()[0], window());
    }

    #[test]
    fn mesai_penceresi_ve_sonraki_baslangic() {
        let s = personal(None);
        assert!(in_work_window(Some(&s), at(9, 0)));
        assert!(!in_work_window(Some(&s), at(21, 0)));
        assert!(!in_work_window(None, at(9, 0)), "ayar yoksa mesai bilinmez: Çıkış serbest");
        assert_eq!(next_work_window(Some(&s), at(7, 0)), Some(at(8, 0)));
        assert_eq!(next_work_window(Some(&s), at(9, 0)), None, "pencerenin içindeyken sonraki yok");
    }

    #[test]
    fn eski_sunucu_mesai_penceresi_gondermezse_bos() {
        let json = serde_json::json!({ "bosta_esigi_sn": 900, "heartbeat_sn": 300, "saat_dilimi": "Europe/Istanbul",
            "sahiplik": "SIRKET", "toplama_pencereleri": null, "gecerlilik_bitis": "2026-12-04T20:00:00+03:00" });
        let s: AgentSettings = serde_json::from_value(json).unwrap();
        assert!(s.mesai_pencereleri.is_empty());
    }
}
