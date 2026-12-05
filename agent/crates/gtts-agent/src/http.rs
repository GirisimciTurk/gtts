//! HTTP istemcileri: CRM için düz istemci, Zaman Servisi için cihaz sertifikalı (mTLS) istemci.

use std::time::Duration;

use anyhow::Context;
use reqwest::{Certificate, Client, ClientBuilder, Identity};

use crate::config::Config;

fn base() -> ClientBuilder {
    Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent(format!("gtts-agent/{}", crate::update::VERSION))
        .https_only(false) // adresler Config'de https (localhost hariç) olarak doğrulanır
}

/// Geliştirmede ve uçtan uca testte sunucunun ve CRM'in sertifikasını imzalayan ek kök CA
/// (GTTS_SERVER_CA_FILE; deneme CRM'i sunucuyla aynı alan adındadır).
fn with_extra_root(builder: ClientBuilder, config: &Config) -> anyhow::Result<ClientBuilder> {
    let Some(path) = &config.server_ca_file else { return Ok(builder) };
    let pem = std::fs::read(path).with_context(|| format!("{} okunamadı", path.display()))?;
    let certs = Certificate::from_pem_bundle(&pem).context("GTTS_SERVER_CA_FILE geçerli bir PEM değil")?;
    Ok(builder.tls_certs_merge(certs))
}

pub fn crm_client(config: &Config) -> anyhow::Result<Client> {
    with_extra_root(base(), config)?.build().context("HTTP istemcisi kurulamadı")
}

/// Kayıttan önce: istemci sertifikası olmadan Zaman Servisi.
pub fn server_client(config: &Config) -> anyhow::Result<Client> {
    with_extra_root(base(), config)?.build().context("HTTP istemcisi kurulamadı")
}

/// Kayıttan sonra: cihaz sertifikasıyla (mTLS) Zaman Servisi.
pub fn device_client(config: &Config, identity_pem: &[u8]) -> anyhow::Result<Client> {
    let identity = Identity::from_pem(identity_pem).context("cihaz sertifikası ya da anahtarı okunamadı")?;
    with_extra_root(base().identity(identity), config)?.build().context("HTTP istemcisi kurulamadı")
}
