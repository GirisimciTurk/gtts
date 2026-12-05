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
}

impl AgentEvent {
    /// Şu anki yerel zamanla yeni bir olay.
    pub fn now(tip: EventType) -> Self {
        Self::at(tip, Local::now().fixed_offset())
    }

    pub fn at(tip: EventType, cihaz_zamani: DateTime<FixedOffset>) -> Self {
        Self { event_uuid: Uuid::new_v4(), tip, cihaz_zamani }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct EventsRequest<'a> {
    pub device_id: Uuid,
    pub gonderim_zamani: DateTime<FixedOffset>,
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
        };
        let json = serde_json::to_value(&ev).unwrap();
        assert_eq!(json["tip"], "IDLE_START");
        assert_eq!(json["cihaz_zamani"], "2026-12-01T10:02:40+03:00");
        assert_eq!(json["event_uuid"], "00000000-0000-0000-0000-000000000000");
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
