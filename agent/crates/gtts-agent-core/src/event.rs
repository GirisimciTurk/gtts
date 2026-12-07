//! Zaman Servisi ile paylaşılan olay sözleşmesi. Alan adları ve değerler
//! `packages/api/src/agent.ts` ile birebir aynı olmalıdır.

use chrono::{DateTime, FixedOffset, Local};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum EventType {
    Logon,
    Logoff,
    Lock,
    Unlock,
    Sleep,
    Wake,
    IdleStart,
    IdleEnd,
    Heartbeat,
    AgentStop,
}

impl EventType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Logon => "LOGON",
            Self::Logoff => "LOGOFF",
            Self::Lock => "LOCK",
            Self::Unlock => "UNLOCK",
            Self::Sleep => "SLEEP",
            Self::Wake => "WAKE",
            Self::IdleStart => "IDLE_START",
            Self::IdleEnd => "IDLE_END",
            Self::Heartbeat => "HEARTBEAT",
            Self::AgentStop => "AGENT_STOP",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentEvent {
    pub event_uuid: Uuid,
    pub tip: EventType,
    pub cihaz_zamani: DateTime<FixedOffset>,
    /// Olay anında açılış sayacı: sunucu olayın gerçek zamanını bilgisayar saatinden bağımsız hesaplar.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sayac: Option<Counter>,
}

impl AgentEvent {
    /// Şu anki yerel zamanla yeni bir olay.
    pub fn now(tip: EventType) -> Self {
        Self::at(tip, Local::now().fixed_offset())
    }

    /// Verilen anda olmuş olay. Sayaç şimdiki sayaçtan aradaki süre düşülerek bulunur: iki zaman da aynı
    /// saatten okunduğu için saat geri alınmış olsa da fark doğrudur.
    pub fn at(tip: EventType, cihaz_zamani: DateTime<FixedOffset>) -> Self {
        let elapsed = (Local::now().fixed_offset() - cihaz_zamani).num_milliseconds().max(0) as u64;
        let sayac = Counter::now().and_then(|c| Some(Counter { calisma: c.calisma, ms: c.ms.checked_sub(elapsed)? }));
        Self { event_uuid: Uuid::new_v4(), tip, cihaz_zamani, sayac }
    }
}

/// Kurcalanmazlık için zaman ölçüsü: bilgisayar açıldığından beri geçen süre (uykuda geçen dahil). Kullanıcı
/// bilgisayarın saatini değiştirse de bu sayaç değişmez. Gönderimde de aynı sayaç gider; sunucu olayın gerçek
/// zamanını kendi saatinden hesaplar: `sunucu zamanı − (gönderimdeki sayaç − olaydaki sayaç)`. Saat ağ yokken
/// geri alınıp sonra düzeltilse bile olay gerçek zamanıyla kaydedilir.
///
/// `calisma` ajanın bu çalışmasının rastgele kimliğidir: yeniden başlatmada sayaç sıfırlanır, farklı
/// çalışmaların sayaçları karşılaştırılmaz (önceki çalışmadan kalan olayın zamanı doğrulanamaz).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Counter {
    pub calisma: Uuid,
    pub ms: u64,
}

impl Counter {
    pub fn now() -> Option<Self> {
        static RUN: std::sync::OnceLock<Uuid> = std::sync::OnceLock::new();
        Some(Self { calisma: *RUN.get_or_init(Uuid::new_v4), ms: uptime_ms()? })
    }
}

/// Açılıştan beri geçen süre (ms), uyku dahil: Linux `CLOCK_BOOTTIME`, Windows `GetTickCount64`.
fn uptime_ms() -> Option<u64> {
    #[cfg(unix)]
    {
        #[cfg(target_os = "linux")]
        let clock = libc::CLOCK_BOOTTIME;
        // macOS'ta CLOCK_MONOTONIC uykuda da ilerler.
        #[cfg(not(target_os = "linux"))]
        let clock = libc::CLOCK_MONOTONIC;
        let mut ts = libc::timespec { tv_sec: 0, tv_nsec: 0 };
        // SAFETY: geçerli bir timespec'e yazar.
        if unsafe { libc::clock_gettime(clock, &mut ts) } != 0 {
            return None;
        }
        Some(ts.tv_sec as u64 * 1000 + ts.tv_nsec as u64 / 1_000_000)
    }
    #[cfg(windows)]
    {
        // SAFETY: parametresiz, her zaman döner.
        Some(unsafe { windows_sys::Win32::System::SystemInformation::GetTickCount64() })
    }
    #[cfg(not(any(unix, windows)))]
    None
}

#[derive(Debug, Clone, Serialize)]
pub struct EventsRequest<'a> {
    pub device_id: Uuid,
    pub gonderim_zamani: DateTime<FixedOffset>,
    /// Gönderim anındaki açılış sayacı (bkz. `Counter`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sayac: Option<Counter>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ag_gecidi_mac: Option<String>,
    pub events: &'a [AgentEvent],
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ClassifyInterval {
    pub baslangic: DateTime<FixedOffset>,
    pub bitis: DateTime<FixedOffset>,
}

/// Sunucunun açılmasını istediği pencere (sabah planı ya da akşam raporu).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum WindowKind {
    Plan,
    Rapor,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WindowPrompt {
    pub tur: WindowKind,
    /// İş günü (YYYY-AA-GG).
    pub tarih: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct EventsResponse {
    pub kabul: u32,
    pub tekrar: u32,
    pub saat_sapmasi: bool,
    pub siniflandir: Vec<ClassifyInterval>,
    /// Eski sunucularda yok.
    #[serde(default)]
    pub pencereler: Vec<WindowPrompt>,
    /// Sunucunun geçersiz bulup almadığı olaylar (geri kalanlar kaydedildi). Eski sunucularda yok.
    #[serde(default)]
    pub atlanan: Vec<SkippedEvent>,
}

/// `POST /agent/events` yanıtında alınmayan bir olay ve nedeni.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SkippedEvent {
    pub event_uuid: Option<Uuid>,
    pub neden: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_like_the_server_contract() {
        let ev = AgentEvent {
            event_uuid: Uuid::nil(),
            tip: EventType::IdleStart,
            cihaz_zamani: DateTime::parse_from_rfc3339("2026-12-01T10:02:40+03:00").unwrap(),
            sayac: None,
        };
        let json = serde_json::to_value(&ev).unwrap();
        assert_eq!(json["tip"], "IDLE_START");
        assert_eq!(json["cihaz_zamani"], "2026-12-01T10:02:40+03:00");
        assert_eq!(json["event_uuid"], "00000000-0000-0000-0000-000000000000");
        assert!(json.get("sayac").is_none());
        let json = serde_json::to_value(AgentEvent { sayac: Some(Counter { calisma: Uuid::nil(), ms: 42 }), ..ev }).unwrap();
        assert_eq!(json["sayac"], serde_json::json!({ "calisma": "00000000-0000-0000-0000-000000000000", "ms": 42 }));
    }

    #[test]
    fn sayac_ilerler_ve_gecmis_olay_geriden_sayar() {
        let a = Counter::now().expect("açılış sayacı");
        let b = Counter::now().unwrap();
        assert_eq!(a.calisma, b.calisma);
        assert!(b.ms >= a.ms);
        let past = AgentEvent::at(EventType::IdleStart, Local::now().fixed_offset() - chrono::Duration::seconds(90));
        let s = past.sayac.unwrap();
        assert_eq!(s.calisma, a.calisma);
        assert!((b.ms.saturating_sub(s.ms) as i64 - 90_000).abs() < 2_000, "{} {}", b.ms, s.ms);
    }

    #[test]
    fn as_str_matches_serde() {
        for t in [EventType::Logon, EventType::IdleEnd, EventType::AgentStop] {
            assert_eq!(serde_json::to_value(t).unwrap(), t.as_str());
        }
    }

    #[test]
    fn parses_server_response() {
        let body = r#"{"kabul":3,"tekrar":0,"saat_sapmasi":false,
            "siniflandir":[{"baslangic":"2026-12-01T07:02:40.000Z","bitis":"2026-12-01T07:21:05.000Z"}]}"#;
        let r: EventsResponse = serde_json::from_str(body).unwrap();
        assert_eq!(r.kabul, 3);
        assert_eq!(r.siniflandir.len(), 1);
        assert!(r.pencereler.is_empty());
        let r: EventsResponse = serde_json::from_str(
            r#"{"kabul":1,"tekrar":0,"saat_sapmasi":false,"siniflandir":[],"pencereler":[{"tur":"PLAN","tarih":"2026-12-01"}]}"#,
        )
        .unwrap();
        assert_eq!(r.pencereler, vec![WindowPrompt { tur: WindowKind::Plan, tarih: "2026-12-01".into() }]);
    }
}
