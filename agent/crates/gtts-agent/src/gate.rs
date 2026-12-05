//! Olay toplama kapısı: kişisel cihazda yalnızca sunucunun verdiği toplama pencerelerinde olay
//! toplanır, HEARTBEAT gönderilir ve ağ geçidi MAC adresi okunur. Şirket cihazında kapı hep açıktır.
//! Ayarlar diske de yazılır; ajan çevrimdışı başlasa bile son bilinen pencereler geçerlidir.

use std::sync::{
    Arc, RwLock,
    atomic::{AtomicBool, Ordering},
};

use chrono::Utc;
use gtts_agent_core::{
    register::Ownership,
    settings::{AgentSettings, collecting, in_work_window, next_work_window},
};

use crate::identity::StateDir;

pub struct Gate {
    registered: Ownership,
    settings: RwLock<Option<AgentSettings>>,
    state: Arc<StateDir>,
    /// Yönetici cihazı uzaktan devre dışı bıraktı: hiçbir olay toplanmaz.
    disabled: AtomicBool,
}

impl Gate {
    pub fn new(registered: Ownership, state: Arc<StateDir>) -> Self {
        let cached = state.load_settings().unwrap_or_else(|e| {
            tracing::warn!(error = %e, "kayıtlı ayarlar okunamadı");
            None
        });
        Self { registered, settings: RwLock::new(cached), state, disabled: AtomicBool::new(false) }
    }

    pub fn is_open(&self) -> bool {
        !self.disabled.load(Ordering::Relaxed)
            && collecting(self.registered, self.settings.read().expect("ayar kilidi").as_ref(), Utc::now())
    }

    /// Geçerli sahiplik: sunucudan ayar geldiyse o (çalışan ya da yönetici değiştirmiş olabilir), yoksa kayıttaki.
    pub fn ownership(&self) -> Ownership {
        self.settings.read().expect("ayar kilidi").as_ref().map_or(self.registered, |s| s.sahiplik)
    }

    /// Mesai penceresinde mi; değilse sonraki pencerenin başlangıcı. Devre dışı cihazda mesai yoktur.
    pub fn work_window(&self) -> (bool, Option<chrono::DateTime<Utc>>) {
        if self.disabled.load(Ordering::Relaxed) {
            return (false, None);
        }
        let settings = self.settings.read().expect("ayar kilidi");
        let now = Utc::now();
        let mesaide = in_work_window(settings.as_ref(), now);
        (mesaide, if mesaide { None } else { next_work_window(settings.as_ref(), now) })
    }

    /// Uzaktan devre dışı bırakma / yeniden etkinleştirme.
    pub fn set_disabled(&self, on: bool) {
        self.disabled.store(on, Ordering::Relaxed);
    }

    /// Boşta eşiği (sn); ayar yoksa varsayılan 15 dakika.
    pub fn idle_threshold_sn(&self) -> u32 {
        self.settings.read().expect("ayar kilidi").as_ref().map_or(15 * 60, |s| s.bosta_esigi_sn)
    }

    pub fn update(&self, settings: AgentSettings) {
        if let Err(e) = self.state.save_settings(&settings) {
            tracing::warn!(error = %e, "ayarlar diske yazılamadı");
        }
        *self.settings.write().expect("ayar kilidi") = Some(settings);
    }
}
