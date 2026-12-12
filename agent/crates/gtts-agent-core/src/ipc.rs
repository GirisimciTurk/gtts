//! Sistem süreci ↔ kullanıcı süreci (tepsi) arasındaki yerel kanal sözleşmesi.
//! Şartname v2 → Masaüstü ajanı → Süreç yapısı: "İki süreç yerel bir kanal (named pipe / Unix
//! soketi) üzerinden konuşur."
//!
//! Satır başına bir JSON mesajı. Tepsi uygulaması sunucuya hiç bağlanmaz; cihaz anahtarı ve token'lar
//! yalnızca sistem sürecindedir. Tepsinin sunucu çağrıları `Api` mesajıyla sistem süreci üzerinden,
//! izin verilen yollarla sınırlı olarak yapılır.

use chrono::{DateTime, FixedOffset, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::event::{ClassifyInterval, WindowKind};

/// Kanal sözleşmesinin sürümü; uyumsuz değişiklikte artırılır (2: ek yükleme).
pub const PROTOCOL_VERSION: u32 = 2;

/// Ek parçasının en fazla ham boyutu; base64 ile satır sınırının (256 KB) altında kalır.
pub const ATTACHMENT_CHUNK: usize = 128 * 1024;
/// Bir ekin en fazla boyutu (sunucu sınırıyla aynı).
pub const ATTACHMENT_MAX: usize = 25 * 1024 * 1024;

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
    /// Ek yükleme parçası (veri base64, en fazla `ATTACHMENT_CHUNK` ham bayt). Parçalar 0'dan sırayla
    /// gelir; `son` parçada sistem süreci dosyayı `/agent/attachments?{sorgu}` adresine yükler ve
    /// sonucu aynı `id` ile `ApiYanit` olarak döner. Sistem süreci dosya yolu okumaz: içerik yalnızca
    /// kullanıcının seçip pencerenin okuduğu baytlardır.
    Ek { id: u64, sorgu: String, dosya_adi: String, parca: u32, son: bool, veri: String },
    /// Bu işletim sistemi hesabında SyncHUB kapalı (`Status.hesap_kapali`) ve kişi açmak istiyor: sistem süreci
    /// CRM girişi başlatır, kodu bu bağlantının `Status.giris`ine koyar. Giriş yapan bilgisayarın sahibiyse
    /// hesap eklenir ve bağlantı normal durumuna geçer; değilse nedeni `Status.sorun`dadır.
    HesabiAc,
    /// Kişi "Şimdi güncelle" dedi: bekleyen yeni sürüm (`Status.guncelleme`) bilgisayar başındayken de
    /// hemen kurulur. Bekleyen sürüm yoksa yok sayılır.
    Guncelle,
}

/// Ek yükleme sorgu dizgisi güvenli mi: yalnızca `anahtar=değer&…` ve tarih/kimlik karakterleri.
pub fn attachment_query_allowed(q: &str) -> bool {
    !q.is_empty()
        && q.len() <= 300
        && q.split('&').all(|kv| {
            kv.split_once('=').is_some_and(|(k, v)| {
                matches!(k, "kayit_turu" | "kayit_id" | "tarih" | "cekim_zamani")
                    && !v.is_empty()
                    && v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':' | '.'))
            })
        })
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
    /// Masaüstü uygulamaları (tepsi ve açık pencereler) kapanmalı: yönetici cihazı uzaktan devre dışı
    /// bıraktı ya da sildi. Devre dışı cihazda tepsi bağlandığı her seferde bunu yeniden alır.
    Kapat { neden: CloseReason, mesaj: String },
}

/// Masaüstü uygulamalarının kapatılma nedeni.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum CloseReason {
    /// Cihaz devre dışı: kayıt durdu; yeniden etkinleştirilince ajan devam eder.
    DevreDisi,
    /// Cihaz silindi: bu bilgisayardaki SyncHUB kimliği silindi, ajan durdu.
    Silindi,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Status {
    pub surum: u32,
    pub device_id: Uuid,
    pub sahiplik: String,
    /// Olay toplanıyor mu (mesai penceresi dışında false: tepsi simgesi gri, "Güne başla" görünür).
    pub toplaniyor: bool,
    /// Boşta eşiği (sn); tepsi IDLE_START'ı buna göre bildirir.
    pub bosta_esigi_sn: u32,
    /// Son gönderim başarılı mı (bağlantı yoksa olaylar kuyrukta bekler).
    pub sunucuya_bagli: bool,
    /// Mesai penceresinde mi (mesaiden 1 saat önce – 2 saat sonra, iş günleri; günü kapatınca biter):
    /// tepside "Çıkış" yoktur, kapatılan tepsi yeniden açılır.
    #[serde(default)]
    pub mesaide: bool,
    /// Mesai dışındayken bir sonraki mesai penceresinin başlangıcı: tepsi o an yeniden açılır.
    #[serde(default)]
    pub sonraki_mesai: Option<DateTime<Utc>>,
    /// CRM oturumu sona erdi ve ajan yeniden giriş bekliyor: tepsi "Yeniden giriş yap" gösterir ve
    /// adresi tarayıcıda açar. Kayıtlar bu sırada bilgisayarda birikir, giriş yapılınca gönderilir.
    #[serde(default)]
    pub giris: Option<Login>,
    /// Sunucuya ulaşılıyor ama istekler kabul edilmiyor (ör. token başka bir çalışana ait): kısa açıklama.
    #[serde(default)]
    pub sorun: Option<String>,
    /// Bilgisayar saati sunucudan 2 dakikadan fazla sapmışsa sapma (sn; artı: bilgisayar ileride).
    #[serde(default)]
    pub saat_farki_sn: Option<i64>,
    /// Bilgisayarda gönderilmeyi bekleyen kayıt sayısı.
    #[serde(default)]
    pub bekleyen: u64,
    /// Bağlanan işletim sistemi hesabında SyncHUB kapalı: bilgisayar başka bir hesapla kaydedildi ve bu hesap
    /// henüz açılmadı. Tepsi yalnızca "Bu hesapta SyncHUB'ı aç"ı gösterir; sunucu çağrıları reddedilir, bu
    /// hesabın oturum ve boşta olayları çalışana yazılmaz. `giris` hesap açma girişinin kodudur.
    #[serde(default)]
    pub hesap_kapali: bool,
    /// Windows'ta indirilip kurulmayı bekleyen yeni SyncHUB sürümü (kişi başından kalkınca, en geç iki gün
    /// içinde kurulur); tepsi ve pencere "Şimdi güncelle" gösterir.
    #[serde(default)]
    pub guncelleme: Option<String>,
    /// `sorun`un türü: OTURUM (oturum bitti, giriş kodu bekleniyor), HESAP (yeniden girişte başka çalışanın
    /// hesabı), SUNUCU (sunucu istekleri kabul etmiyor). Pencere başlığı buna göre seçilir.
    #[serde(default)]
    pub sorun_turu: Option<String>,
}

/// Bekleyen yeniden giriş: doğrulama adresi (kod ekli), kod ve kodun geçerlilik bitişi.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Login {
    pub adres: String,
    pub kod: String,
    pub bitis: DateTime<Utc>,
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
    "/agent/attachments",
    "/agent/notifications",
    "/agent/history",
    "/agent/timesheet",
    "/agent/corrections",
    "/agent/preferences",
    "/agent/account",
    "/agent/feedback",
    "/agent/device/ownership",
    // Web panelinin masaüstüne gelen bölümleri: sunucu aynı web rotalarını cihaz kimliğiyle verir, yetki
    // web'dekiyle aynıdır (server/src/auth/device-user.ts). Yalnızca pencerelerin kullandıkları açıktır.
    "/agent/web/leave-requests",
    "/agent/web/corrections",
    "/agent/web/field-days",
    "/agent/web/overtime",
    "/agent/web/declarations",
    "/agent/web/presence/live",
    "/agent/web/recognitions",
    "/agent/web/me/achievements",
    "/agent/web/achievements/hall",
    "/agent/web/questions",
    "/agent/web/bounties",
    "/agent/web/me/week",
    "/agent/web/me/access-log",
    // Tepsi ve pencerelerin hataları: sunucuya gitmez, ajan kendi hata kaydına alır ve dakikada bir gönderir.
    "/agent/errors",
];

/// Yol izinli mi: izinli bir önekle başlar, `..` ve sorgu dışı garip karakter içermez.
pub fn api_path_allowed(method: &str, path: &str) -> bool {
    matches!(method, "GET" | "POST" | "PUT" | "PATCH")
        && !path.contains("..")
        && path.chars().all(|c| c.is_ascii_alphanumeric() || "/-_?=&.%".contains(c))
        && ALLOWED_API_PREFIXES.iter().any(|p| path.starts_with(p))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ek_sorgusu() {
        assert!(attachment_query_allowed("kayit_turu=GUNLUK_RAPOR&tarih=bugun&cekim_zamani=2026-11-01T09:00:00.000Z"));
        assert!(attachment_query_allowed("kayit_turu=SAHA&kayit_id=0b8e7c1e-3f5a-4a7e-9a0e-0d6f2a1b2c3d"));
        assert!(!attachment_query_allowed(""));
        assert!(!attachment_query_allowed("kayit_turu=SAHA&yol=../../etc"));
        assert!(!attachment_query_allowed("kayit_turu=SAHA#x"));
        assert!(!attachment_query_allowed("kayit_turu=SAHA&kayit_id=a/b"));
    }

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
    fn eski_ajanin_durumu_okunur() {
        // Yeni alanlar eklenmeden önceki ajanın durum mesajı: varsayılanlarla okunur.
        let m: Message = serde_json::from_str(
            r#"{"tur":"DURUM","surum":2,"device_id":"00000000-0000-0000-0000-000000000000","sahiplik":"SIRKET",
                "toplaniyor":true,"bosta_esigi_sn":300,"sunucuya_bagli":true}"#,
        )
        .unwrap();
        let Message::Durum(s) = m else { panic!("durum bekleniyordu") };
        assert_eq!((s.giris, s.sorun, s.saat_farki_sn, s.bekleyen), (None, None, None, 0));
    }

    #[test]
    fn yalnizca_izinli_yollar() {
        assert!(api_path_allowed("POST", "/agent/classify"));
        assert!(api_path_allowed("GET", "/agent/day/2026-12-01/report"));
        assert!(api_path_allowed("POST", "/agent/meeting/suggestions/6f1c"));
        assert!(api_path_allowed("GET", "/agent/notifications?sonra=42"));
        assert!(api_path_allowed("GET", "/agent/history?ay=2026-11"));
        assert!(api_path_allowed("GET", "/agent/timesheet?ay=2026-11"));
        assert!(api_path_allowed("POST", "/agent/timesheet"));
        assert!(api_path_allowed("POST", "/agent/corrections"));
        assert!(api_path_allowed("PUT", "/agent/preferences"));
        assert!(api_path_allowed("GET", "/agent/meetings?baslangic=2026-12-02"));
        assert!(api_path_allowed("POST", "/agent/meetings/0b8e7c1e-3f5a-4a7e-9a0e-0d6f2a1b2c3d/answer"));
        assert!(api_path_allowed("GET", "/agent/meetings/ekyp"));
        assert!(api_path_allowed("PUT", "/agent/meetings/ekyp/0b8e7c1e-3f5a-4a7e-9a0e-0d6f2a1b2c3d/label"));
        assert!(!api_path_allowed("POST", "/agent/register"));
        assert!(!api_path_allowed("POST", "/agent/events"));
        assert!(!api_path_allowed("GET", "/me/day/2026-12-01"));
        assert!(!api_path_allowed("GET", "/agent/day/../../me/week"));
        assert!(api_path_allowed("PATCH", "/agent/tasks/0b8e7c1e-3f5a-4a7e-9a0e-0d6f2a1b2c3d"));
        assert!(!api_path_allowed("DELETE", "/agent/tasks"));
    }

    #[test]
    fn web_yollari_yalnizca_masaustundekiler() {
        assert!(api_path_allowed("GET", "/agent/web/leave-requests?bekleyen=true"));
        assert!(api_path_allowed("POST", "/agent/web/leave-requests/0b8e7c1e-3f5a-4a7e-9a0e-0d6f2a1b2c3d/decision"));
        assert!(api_path_allowed("POST", "/agent/web/overtime/decision"));
        assert!(api_path_allowed("POST", "/agent/web/declarations/approve"));
        assert!(api_path_allowed("GET", "/agent/web/presence/live"));
        assert!(api_path_allowed("POST", "/agent/web/recognitions"));
        assert!(api_path_allowed("GET", "/agent/web/me/access-log"));
        // Ana ekran: sorular ve yanıtları, açık görev ilanları, günün yıldızı.
        assert!(api_path_allowed("GET", "/agent/web/questions/merak"));
        assert!(api_path_allowed("GET", "/agent/web/questions?durum=yanitsiz&limit=3"));
        assert!(api_path_allowed("POST", "/agent/web/questions/0b8e7c1e-3f5a-4a7e-9a0e-0d6f2a1b2c3d/answers"));
        assert!(api_path_allowed("GET", "/agent/web/bounties?liste=ACIK&limit=3"));
        assert!(api_path_allowed("POST", "/agent/web/bounties/0b8e7c1e-3f5a-4a7e-9a0e-0d6f2a1b2c3d/claim"));
        assert!(api_path_allowed("GET", "/agent/web/achievements/hall"));
        assert!(!api_path_allowed("GET", "/agent/web/achievements/awards?ay=2026-12"));
        // Web'in geri kalanı (dışa aktarma, hesap, diğer kişilerin bakiyesi) masaüstünden açılmaz.
        assert!(!api_path_allowed("GET", "/agent/web/me/export"));
        assert!(!api_path_allowed("GET", "/agent/web/leave-balances/0b8e7c1e-3f5a-4a7e-9a0e-0d6f2a1b2c3d"));
        assert!(!api_path_allowed("GET", "/agent/web/presence/../me/export"));
        assert!(!api_path_allowed("GET", "/leave-requests"));
    }
}
