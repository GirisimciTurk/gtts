//! `GET /agent/config` sözleşmesi (`packages/api/src/agent.ts` → AgentConfigResponse) ve
//! kişisel cihazda "şu an olay toplanabilir mi" kuralı.
//!
//! Toplama pencerelerini sunucu hesaplar (mesai ± süre, tatil ve izin günleri hariç); ajan saat
//! dilimi ya da tatil bilmez, yalnızca anları karşılaştırır. Kişisel cihazda ayar hiç alınamadıysa
//! ya da süresi geçtiyse (uzun süre çevrimdışı) olay toplanmaz: mahremiyet tarafında kalınır.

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
    /// Kişisel cihazda toplama aralıkları; şirket cihazında `None` (sınır yok).
    pub toplama_pencereleri: Option<Vec<Window>>,
    pub gecerlilik_bitis: DateTime<FixedOffset>,
}

/// Şu an olay toplanabilir mi. `registered` kayıttaki sahipliktir; sunucudan gelen ayar varsa o geçerlidir
/// (yönetici sahipliği değiştirmiş olabilir).
pub fn collecting(registered: Ownership, settings: Option<&AgentSettings>, now: DateTime<Utc>) -> bool {
    let ownership = settings.map_or(registered, |s| s.sahiplik);
    if ownership == Ownership::Sirket {
        return true;
    }
    let Some(s) = settings else { return false };
    if now > s.gecerlilik_bitis {
        return false;
    }
    match &s.toplama_pencereleri {
        None => true,
        Some(windows) => windows.iter().any(|w| w.baslangic <= now && now < w.bitis),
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
            gecerlilik_bitis: (at(23, 0) + chrono::TimeDelta::days(3)).fixed_offset(),
        }
    }

    fn window() -> Window {
        Window { baslangic: at(8, 0).fixed_offset(), bitis: at(20, 0).fixed_offset() }
    }

    #[test]
    fn sirket_cihazi_her_zaman_toplar() {
        assert!(collecting(Ownership::Sirket, None, at(3, 0)));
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
}
