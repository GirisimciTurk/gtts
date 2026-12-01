//! Sistem süreci ↔ kullanıcı süreci (tepsi) arasındaki yerel kanal sözleşmesi.
//! Şartname v2 → Masaüstü ajanı → Süreç yapısı: "İki süreç yerel bir kanal (named pipe / Unix
//! soketi) üzerinden konuşur."
//!
//! Satır başına bir JSON mesajı. Tepsi uygulaması sunucuya hiç bağlanmaz; cihaz anahtarı ve token'lar
//! yalnızca sistem sürecindedir. Tepsinin sunucu çağrıları `Api` mesajıyla sistem süreci üzerinden,
//! izin verilen yollarla sınırlı olarak yapılır.

use chrono::{DateTime, FixedOffset};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::event::{ClassifyInterval, WindowKind};

/// Kanal sözleşmesinin sürümü; uyumsuz değişiklikte artırılır.
pub const PROTOCOL_VERSION: u32 = 1;

/// Tepsi → sistem süreci.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "tur", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Request {
    /// Bağlantının ilk mesajı.
    Merhaba { surum: u32 },
    /// Boşta eşiği aşıldı; `son_girdi` son klavye/fare girdisinin anıdır (IDLE_START).
    Bosta { son_girdi: DateTime<FixedOffset> },
    /// Girdi geri geldi (IDLE_END).
    Dondu { zaman: DateTime<FixedOffset> },
    /// Sunucu çağrısı; yanıt aynı `id` ile `ApiYanit` olarak gelir.
    Api { id: u64, method: String, path: String, govde: Option<serde_json::Value> },
}

/// Sistem süreci → tepsi.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "tur", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Message {
    /// Bağlantıda ve durum değiştikçe gönderilir.
    Durum(Status),
    ApiYanit { id: u64, durum: u16, govde: serde_json::Value },
    /// Mola penceresi açılması gereken aralıklar (sunucunun `siniflandir` yanıtı).
    Siniflandir { araliklar: Vec<ClassifyInterval> },
    /// Sabah planı ya da akşam raporu penceresi açılmalı (kararı sunucu verir).
    Pencere { pencere: WindowKind, tarih: String },
    /// İstek reddedildi (ör. izin verilmeyen yol, eski sürüm).
    Hata { mesaj: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Status {
    pub surum: u32,
    pub device_id: Uuid,
    pub sahiplik: String,
    /// Olay toplanıyor mu (kişisel cihazda pencere dışında false: tepsi simgesi gri).
    pub toplaniyor: bool,
    /// Boşta eşiği (sn); tepsi IDLE_START'ı buna göre bildirir.
    pub bosta_esigi_sn: u32,
    /// Son gönderim başarılı mı (bağlantı yoksa olaylar kuyrukta bekler).
    pub sunucuya_bagli: bool,
}

/// Tepsinin sistem süreci üzerinden çağırabileceği sunucu yolları (önek eşleşmesi).
pub const ALLOWED_API_PREFIXES: &[&str] = &[
    "/agent/classify",
    "/agent/timer",
    "/agent/meeting",
    "/agent/tasks",
    "/agent/people",
    "/agent/day/",
    "/agent/field-days",
    "/agent/leave",
];

/// Yol izinli mi: izinli bir önekle başlar, `..` ve sorgu dışı garip karakter içermez.
pub fn api_path_allowed(method: &str, path: &str) -> bool {
    matches!(method, "GET" | "POST" | "PUT")
        && !path.contains("..")
        && path.chars().all(|c| c.is_ascii_alphanumeric() || "/-_?=&.%".contains(c))
        && ALLOWED_API_PREFIXES.iter().any(|p| path.starts_with(p))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mesajlar_etiketli_json() {
        let r = Request::Bosta { son_girdi: DateTime::parse_from_rfc3339("2026-12-01T10:02:40+03:00").unwrap() };
        assert_eq!(
            serde_json::to_string(&r).unwrap(),
            r#"{"tur":"BOSTA","son_girdi":"2026-12-01T10:02:40+03:00"}"#
        );
        let m: Message = serde_json::from_str(r#"{"tur":"HATA","mesaj":"x"}"#).unwrap();
        assert_eq!(m, Message::Hata { mesaj: "x".into() });
    }

    #[test]
    fn yalnizca_izinli_yollar() {
        assert!(api_path_allowed("POST", "/agent/classify"));
        assert!(api_path_allowed("GET", "/agent/day/2026-12-01/report"));
        assert!(api_path_allowed("POST", "/agent/meeting/suggestions/6f1c"));
        assert!(!api_path_allowed("POST", "/agent/register"));
        assert!(!api_path_allowed("POST", "/agent/events"));
        assert!(!api_path_allowed("GET", "/me/day/2026-12-01"));
        assert!(!api_path_allowed("GET", "/agent/day/../../me/week"));
        assert!(!api_path_allowed("DELETE", "/agent/tasks"));
    }
}
