//! `gtts-agent register`: CRM girişi (cihaz akışı), anahtar üretimi ve cihaz kaydı.

use anyhow::Context;
use chrono::Utc;
use gtts_agent_core::register::{Ownership, RegisterRequest, RegisterResponse, current_platform};
use rcgen::{CertificateParams, DistinguishedName, DnType, KeyPair, PKCS_ECDSA_P256_SHA256};

use crate::{
    config::Config,
    http,
    identity::{DeviceInfo, StateDir, Tokens},
    oauth::{Oidc, to_tokens},
};

/// Zaman Servisi kaydı reddetti (ör. giriş yapan aktif bir çalışan değil): yeni kodla aynı hesap yine reddedilir.
#[derive(Debug, thiserror::Error)]
#[error("kayıt reddedildi: {0}")]
pub struct Rejected(pub String);

/// Kayıt reddinin tepside görünen metni. Sunucunun Türkçe gerekçesi (ör. aktif çalışan değil) kişiye
/// anlamlıdır; doğrulama ve sunucu hataları (token, CSR, 5xx, JSON olmayan gövde) değildir.
fn rejection_text(durum: u16, hata: Option<&str>) -> String {
    match (durum, hata) {
        (401, _) => "Giriş doğrulanamadı; yeniden giriş yap.".to_owned(),
        (403 | 409 | 422, Some(h)) => h.to_owned(),
        (400..=499, _) => "Bilgisayar kaydedilemedi; sürerse sistem yöneticisine haber ver.".to_owned(),
        _ => "SyncHUB sunucusuna ulaşılamadı; birazdan yeniden dene.".to_owned(),
    }
}

/// Cihazın anahtar çiftini üretir ve CSR'yi hazırlar. Konu (CN) sunucuda cihaz kimliğiyle değiştirilir.
pub fn key_and_csr() -> anyhow::Result<(KeyPair, String)> {
    let key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).context("anahtar üretilemedi")?;
    let mut params = CertificateParams::new(Vec::<String>::new())?;
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, "gtts-ajan");
    params.distinguished_name = dn;
    let csr = params.serialize_request(&key).context("CSR üretilemedi")?.pem()?;
    Ok((key, csr))
}

pub async fn run(config: &Config, sahiplik: Ownership) -> anyhow::Result<()> {
    let state = StateDir::new(&config.state_dir);
    if state.is_registered() {
        let old = state.load_device()?;
        eprintln!("Uyarı: bu bilgisayar zaten kayıtlı (cihaz {}). Yeni kayıt eski cihazın yerine geçer;", old.device_id);
        eprintln!("eski cihaz yönetim ekranından devre dışı bırakılmalıdır.");
    }

    let oidc = Oidc::discover(http::crm_client(config)?, &config.crm_issuer).await?;
    let auth = oidc.start_device_flow().await?;
    println!();
    println!("SyncHUB girişi: tarayıcıda şu adresi açın ve şirket e-postanız ile CRM şifrenizle giriş yapın:");
    println!();
    println!("    {}", auth.verification_uri_complete.as_deref().unwrap_or(&auth.verification_uri));
    println!();
    println!("Kod: {}   (süre: {} dakika)", auth.user_code, auth.expires_in / 60);
    println!();
    let tokens = to_tokens(oidc.poll(&auth).await?, None)?;
    println!("Giriş yapıldı. Cihaz kaydediliyor…");
    let info = complete(config, &state, sahiplik, tokens).await?;
    println!("Cihaz kaydedildi: {} ({}).", info.device_id, sahiplik.as_str());
    // Uzaktan silinmiş bilgisayar yeniden kaydedildi: servis yeniden başlayabilir.
    #[cfg(windows)]
    crate::config::registry::delete_hklm_key(crate::service::SILINDI_ANAHTARI);
    if info.ofis_id.is_none() {
        println!("Not: personel kartınızda ofis tanımlı değil; ofis eşlemesi yapılamayacak.");
    }
    if cfg!(target_os = "linux") {
        println!("Ajanı başlatmak için: sudo systemctl start gtts-agent");
    }
    Ok(())
}

/// Giriş yapılmış kullanıcının token'larıyla anahtarı üretir, cihazı Zaman Servisine kaydeder ve kimliği
/// durum klasörüne yazar. Komut satırı kaydı ve Windows servisinin kendiliğinden kaydı ortak kullanır.
pub async fn complete(config: &Config, state: &StateDir, sahiplik: Ownership, tokens: Tokens) -> anyhow::Result<DeviceInfo> {
    let (key, csr) = key_and_csr()?;
    let hostname = gethostname::gethostname().to_string_lossy().into_owned();
    let body = RegisterRequest {
        csr: &csr,
        platform: current_platform(),
        sahiplik,
        cihaz_adi: (!hostname.is_empty()).then_some(hostname.as_str()),
    };
    let res = http::server_client(config)?
        .post(format!("{}/agent/register", config.server_url))
        .bearer_auth(tokens.access_token.as_deref().expect("to_tokens erişim token'ı yazar"))
        .json(&body)
        .send()
        .await
        .context("Zaman Servisine ulaşılamadı")?;
    if res.status() != reqwest::StatusCode::CREATED {
        let status = res.status();
        let body = res.text().await.unwrap_or_default();
        let hata = serde_json::from_str::<serde_json::Value>(&body).ok().and_then(|v| v["hata"].as_str().map(str::to_owned));
        // Ham yanıt (kod, teknik metin) günlüğe; tepside kişinin anlayacağı metin.
        tracing::warn!(durum = status.as_u16(), govde = %body.chars().take(500).collect::<String>(), "sunucu cihaz kaydını kabul etmedi");
        return Err(Rejected(rejection_text(status.as_u16(), hata.as_deref())).into());
    }
    let reg: RegisterResponse = res.json().await.context("kayıt yanıtı okunamadı")?;

    let info = DeviceInfo {
        device_id: reg.device_id,
        sahiplik: sahiplik.as_str().to_owned(),
        ofis_id: reg.ofis_id,
        sertifika_bitis: reg.gecerlilik_bitis.to_utc(),
        kayit_zamani: Utc::now(),
    };
    // Önce SyncHUB'ın açık olacağı hesaplar (önceki kayıttan kalan liste atılır); kayıt işareti en son yazılır.
    crate::accounts::reset_for_registration(state);
    state.save_registration(&info, &key.serialize_pem(), &reg.sertifika, &tokens)?;
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn red_metni_teknik_ayrinti_gostermez() {
        assert_eq!(rejection_text(403, Some("Kullanıcı aktif bir çalışan değil")), "Kullanıcı aktif bir çalışan değil");
        assert_eq!(rejection_text(401, Some("Geçersiz ya da süresi dolmuş token")), "Giriş doğrulanamadı; yeniden giriş yap.");
        assert_eq!(rejection_text(400, Some("CSR okunamadı")), "Bilgisayar kaydedilemedi; sürerse sistem yöneticisine haber ver.");
        assert_eq!(rejection_text(502, None), "SyncHUB sunucusuna ulaşılamadı; birazdan yeniden dene.");
    }

    #[test]
    fn p256_anahtar_ve_csr_uretir() {
        let (key, csr) = key_and_csr().unwrap();
        assert!(csr.starts_with("-----BEGIN CERTIFICATE REQUEST-----"));
        assert!(key.serialize_pem().starts_with("-----BEGIN PRIVATE KEY-----"));
        assert!(key.is_compatible(&PKCS_ECDSA_P256_SHA256));
    }
}
