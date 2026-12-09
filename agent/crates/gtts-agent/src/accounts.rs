//! Bu bilgisayarda SyncHUB'ın açık olduğu işletim sistemi hesapları (`hesaplar.json`, durum klasöründe).
//!
//! Bilgisayar bir çalışana kayıtlıdır; aynı bilgisayara başka hesaplar da girebilir (BT yöneticisi, uzak
//! masaüstü, ortak ofis bilgisayarı). Yalnızca buradaki hesaplarda tepsi çalışanın verisini gösterir ve
//! o hesapların oturum, kilit ve boşta olayları çalışana yazılır. Başka bir hesapta tepsi "Bu hesapta
//! SyncHUB'ı aç"ı gösterir; bilgisayarın sahibi o hesapta CRM'e girerse hesap eklenir (`ipc_server`).
//!
//! Hesap kimliği: Windows'ta kullanıcının SID'i (`S-1-5-21-…`), Linux'ta `uid:<sayı>`.
//! Kayıtta kaydı yapan hesap eklenir (Linux: `sudo` ile çalıştıranın kullanıcısı; Windows: kayıt
//! tamamlandığında konsoldaki oturumun kullanıcısı). Liste boşsa (bu özellikten önce kaydedilmiş
//! bilgisayar ya da kaydı yapan hesap bulunamadı) yerel konsoldan bağlanan ilk tepsinin hesabı eklenir;
//! o zamana kadar bütün yerel hesaplar açık sayılır (eski davranış).

use std::{path::PathBuf, sync::Mutex};

use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::identity::StateDir;

pub const FILE: &str = "hesaplar.json";

#[derive(Debug, Default, Serialize, Deserialize)]
struct Stored {
    hesaplar: Vec<String>,
}

pub struct Accounts {
    path: PathBuf,
    list: Mutex<Vec<String>>,
    /// Liste her değiştiğinde artar: toplayıcılar ve kilitli tepsi bağlantıları yeniden bakar.
    changed: watch::Sender<u64>,
}

impl Accounts {
    pub fn load(state: &StateDir) -> Self {
        let path = state.root().join(FILE);
        let list = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice::<Stored>(&b).ok())
            .map(|s| s.hesaplar)
            .unwrap_or_default();
        Self {
            path,
            list: Mutex::new(list),
            changed: watch::Sender::new(0),
        }
    }

    #[cfg(test)]
    pub fn in_memory(list: &[&str]) -> Self {
        Self {
            path: std::env::temp_dir()
                .join(format!("gtts-hesaplar-test-{}.json", uuid::Uuid::new_v4())),
            list: Mutex::new(list.iter().map(|s| (*s).to_owned()).collect()),
            changed: watch::Sender::new(0),
        }
    }

    /// Bu hesapta SyncHUB açık mı. Liste boşken (henüz bağlanmadı) bütün hesaplar açıktır.
    pub fn allows(&self, account: &str) -> bool {
        let list = self.list.lock().expect("hesap kilidi");
        list.is_empty() || list.iter().any(|a| a == account)
    }

    /// Liste boş mu (henüz hiçbir hesaba bağlanmadı).
    pub fn is_unbound(&self) -> bool {
        self.list.lock().expect("hesap kilidi").is_empty()
    }

    /// Hesabı ekler ve kaydeder; zaten varsa `false`.
    pub fn add(&self, account: &str) -> anyhow::Result<bool> {
        let mut list = self.list.lock().expect("hesap kilidi");
        if list.iter().any(|a| a == account) {
            return Ok(false);
        }
        let mut next = list.clone();
        next.push(account.to_owned());
        crate::identity::write_atomic(
            &self.path,
            &serde_json::to_vec(&Stored {
                hesaplar: next.clone(),
            })?,
            false,
        )?;
        *list = next;
        drop(list);
        self.changed.send_modify(|n| *n += 1);
        tracing::info!(hesap = account, "SyncHUB bu hesapta açıldı");
        Ok(true)
    }

    /// Liste boşsa hesabı ilk hesap olarak ekler (eski kayıtlar ve kaydı yapanı bilinmeyen bilgisayarlar).
    pub fn bind_if_unbound(&self, account: &str) {
        if self.is_unbound()
            && let Err(e) = self.add(account)
        {
            tracing::warn!(error = format!("{e:#}"), "hesap kaydedilemedi");
        }
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }
}

/// Kayıttan hemen sonra: önceki kayıttan kalan listeyi atar, kaydı yapan hesabı (bulunabildiyse) yazar.
pub fn reset_for_registration(state: &StateDir) {
    let path = state.root().join(FILE);
    let _ = std::fs::remove_file(&path);
    let Some(account) = registering_account() else {
        tracing::info!(
            "kaydı yapan hesap belirlenemedi; tepsisi ilk bağlanan yerel hesap eklenecek"
        );
        return;
    };
    let accounts = Accounts::load(state);
    if let Err(e) = accounts.add(&account) {
        tracing::warn!(error = format!("{e:#}"), "kaydı yapan hesap yazılamadı");
    }
}

/// Kaydı yapan işletim sistemi hesabı.
fn registering_account() -> Option<String> {
    #[cfg(unix)]
    {
        // `sudo gtts-agent register` (ya da pkexec): yetki yükselten kullanıcı; root'un kendisi değil.
        let elevated = ["SUDO_UID", "PKEXEC_UID"]
            .iter()
            .find_map(|k| std::env::var(k).ok()?.parse::<u32>().ok().filter(|u| *u != 0));
        if let Some(uid) = elevated {
            return Some(unix_account(uid));
        }
        // SAFETY: getuid her zaman başarılıdır.
        let uid = unsafe { libc::getuid() };
        (uid != 0).then(|| unix_account(uid))
    }
    #[cfg(windows)]
    {
        crate::platform::account_windows::console_account()
    }
    #[cfg(not(any(unix, windows)))]
    None
}

#[cfg(unix)]
pub fn unix_account(uid: u32) -> String {
    format!("uid:{uid}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bos_liste_hepsine_acik_ilk_hesap_baglanir() {
        let a = Accounts::in_memory(&[]);
        assert!(a.allows("uid:1000") && a.allows("uid:1001"));
        let mut rx = a.subscribe();
        a.bind_if_unbound("uid:1000");
        assert!(rx.has_changed().unwrap());
        rx.mark_unchanged();
        assert!(a.allows("uid:1000"));
        assert!(!a.allows("uid:1001"));
        // Bağlandıktan sonra ikinci hesap kendiliğinden eklenmez.
        a.bind_if_unbound("uid:1001");
        assert!(!a.allows("uid:1001") && !rx.has_changed().unwrap());
        assert!(a.add("uid:1001").unwrap());
        assert!(a.allows("uid:1001") && rx.has_changed().unwrap());
        assert!(!a.add("uid:1001").unwrap());
        let _ = std::fs::remove_file(&a.path);
    }

    #[test]
    fn diske_yazilir_ve_okunur() {
        let dir = std::env::temp_dir().join(format!("gtts-hesaplar-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = StateDir::new(&dir);
        Accounts::load(&state).add("S-1-5-21-1-2-3-1001").unwrap();
        let again = Accounts::load(&state);
        assert!(again.allows("S-1-5-21-1-2-3-1001"));
        assert!(!again.allows("S-1-5-21-1-2-3-500"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
