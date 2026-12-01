//! `POST /agent/register` sözleşmesi (`packages/api/src/agent.ts` → AgentRegisterRequest/Response).

use chrono::{DateTime, FixedOffset};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Ownership {
    /// Şirket cihazı: ajan kapatılamaz.
    Sirket,
    /// Çalışanın kişisel cihazı: yalnızca mesai saatlerinde olay toplanır.
    Kisisel,
}

impl std::str::FromStr for Ownership {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.to_ascii_uppercase().as_str() {
            "SIRKET" => Ok(Self::Sirket),
            "KISISEL" => Ok(Self::Kisisel),
            _ => Err(format!("sahiplik SIRKET ya da KISISEL olmalı: {s}")),
        }
    }
}

impl Ownership {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Sirket => "SIRKET",
            Self::Kisisel => "KISISEL",
        }
    }
}

/// Sunucunun beklediği platform adı.
pub fn current_platform() -> &'static str {
    match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "macos",
        _ => "linux",
    }
}

#[derive(Debug, Serialize)]
pub struct RegisterRequest<'a> {
    /// PEM biçiminde PKCS#10 sertifika isteği.
    pub csr: &'a str,
    pub platform: &'a str,
    pub sahiplik: Ownership,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cihaz_adi: Option<&'a str>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RegisterResponse {
    pub device_id: Uuid,
    pub sertifika: String,
    pub ca_sertifikasi: String,
    pub gecerlilik_bitis: DateTime<FixedOffset>,
    pub ofis_id: Option<i64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sunucu_sozlesmesiyle_ayni_alanlar() {
        let req = RegisterRequest { csr: "PEM", platform: "linux", sahiplik: Ownership::Kisisel, cihaz_adi: None };
        let json = serde_json::to_value(&req).unwrap();
        assert_eq!(json, serde_json::json!({ "csr": "PEM", "platform": "linux", "sahiplik": "KISISEL" }));
        assert_eq!("sirket".parse::<Ownership>().unwrap(), Ownership::Sirket);
        assert!("baska".parse::<Ownership>().is_err());
    }
}
