//! Oturum izleyici: işletim sisteminin oturum ve güç bildirimlerini SyncHUB olaylarına çevirir ve
//! kullanıcının bilgisayar başında olup olamayacağını (HEARTBEAT gönderilip gönderilmeyeceğini) tutar.
//!
//! Platform katmanı (Linux'ta logind, Windows'ta WTS) yalnızca bildirimleri `Signal` olarak verir;
//! hangi bildirimin hangi olaya dönüştüğü burada, platformdan bağımsız ve test edilebilir biçimde durur.

use std::collections::HashMap;

use crate::event::EventType;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Signal {
    /// Bir oturum göründü. `initial`: ajan başlarken zaten açık olan oturum (LOGON üretilmez).
    SessionAppeared { id: String, graphical: bool, active: bool, locked: bool, initial: bool },
    SessionGone { id: String },
    LockedChanged { id: String, locked: bool },
    /// Kullanıcı değiştirme: oturum ön plandan çıktı ya da geri geldi (olay üretmez).
    ActiveChanged { id: String, active: bool },
    /// true: uykuya geçiliyor, false: uyanıldı.
    PrepareForSleep(bool),
    /// Konsol ekranı açıldı (true) ya da kapandı (false). Olay üretmez; ekran kapalıyken kullanıcı başında
    /// sayılmaz. Windows'un modern bekleme kipinde (kapak kapalı) uyku bildirimi gelmez, yalnızca bu gelir.
    DisplayChanged(bool),
}

#[derive(Debug, Clone, Copy)]
struct SessionState {
    active: bool,
    locked: bool,
}

#[derive(Debug, Default)]
pub struct Tracker {
    /// Yalnızca yerel grafik kullanıcı oturumları izlenir (SSH, giriş ekranı vb. değil).
    sessions: HashMap<String, SessionState>,
    sleeping: bool,
    display_off: bool,
}

impl Tracker {
    pub fn new() -> Self {
        Self::default()
    }

    /// Bir bildirimi uygular ve üretilecek olayları döner.
    pub fn apply(&mut self, signal: Signal) -> Vec<EventType> {
        match signal {
            Signal::SessionAppeared { id, graphical, active, locked, initial } => {
                if !graphical || self.sessions.contains_key(&id) {
                    return vec![];
                }
                self.sessions.insert(id, SessionState { active, locked });
                if initial { vec![] } else { vec![EventType::Logon] }
            }
            Signal::SessionGone { id } => match self.sessions.remove(&id) {
                Some(_) => vec![EventType::Logoff],
                None => vec![],
            },
            Signal::LockedChanged { id, locked } => match self.sessions.get_mut(&id) {
                Some(s) if s.locked != locked => {
                    s.locked = locked;
                    vec![if locked { EventType::Lock } else { EventType::Unlock }]
                }
                _ => vec![],
            },
            Signal::ActiveChanged { id, active } => {
                if let Some(s) = self.sessions.get_mut(&id) {
                    s.active = active;
                }
                vec![]
            }
            Signal::PrepareForSleep(start) if start != self.sleeping => {
                self.sleeping = start;
                vec![if start { EventType::Sleep } else { EventType::Wake }]
            }
            Signal::PrepareForSleep(_) => vec![],
            Signal::DisplayChanged(on) => {
                self.display_off = !on;
                vec![]
            }
        }
    }

    /// Ön planda, kilidi açık bir grafik oturum var ve bilgisayar uykuda değil.
    /// HEARTBEAT yalnızca bu durumda gönderilir; aksi halde sunucu kilitli ekranı aktif sayardı.
    pub fn present(&self) -> bool {
        !self.sleeping && !self.display_off && self.sessions.values().any(|s| s.active && !s.locked)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use EventType::*;

    fn appeared(id: &str, locked: bool, initial: bool) -> Signal {
        Signal::SessionAppeared { id: id.into(), graphical: true, active: true, locked, initial }
    }

    #[test]
    fn giris_kilit_ve_cikis() {
        let mut t = Tracker::new();
        assert!(!t.present());
        assert_eq!(t.apply(appeared("3", false, false)), vec![Logon]);
        assert!(t.present());
        assert_eq!(t.apply(Signal::LockedChanged { id: "3".into(), locked: true }), vec![Lock]);
        assert!(!t.present());
        // Aynı değer tekrar gelirse olay üretilmez.
        assert_eq!(t.apply(Signal::LockedChanged { id: "3".into(), locked: true }), vec![]);
        assert_eq!(t.apply(Signal::LockedChanged { id: "3".into(), locked: false }), vec![Unlock]);
        assert_eq!(t.apply(Signal::SessionGone { id: "3".into() }), vec![Logoff]);
        assert!(!t.present());
    }

    #[test]
    fn baslangicta_acik_oturum_logon_uretmez() {
        let mut t = Tracker::new();
        assert_eq!(t.apply(appeared("2", false, true)), vec![]);
        assert!(t.present());
        let mut locked = Tracker::new();
        locked.apply(appeared("2", true, true));
        assert!(!locked.present());
    }

    #[test]
    fn grafik_olmayan_oturumlar_yok_sayilir() {
        let mut t = Tracker::new();
        let ssh = Signal::SessionAppeared { id: "9".into(), graphical: false, active: true, locked: false, initial: false };
        assert_eq!(t.apply(ssh), vec![]);
        assert_eq!(t.apply(Signal::LockedChanged { id: "9".into(), locked: true }), vec![]);
        assert_eq!(t.apply(Signal::SessionGone { id: "9".into() }), vec![]);
        assert!(!t.present());
    }

    #[test]
    fn uyku_ve_uyanma() {
        let mut t = Tracker::new();
        t.apply(appeared("3", false, true));
        assert_eq!(t.apply(Signal::PrepareForSleep(true)), vec![Sleep]);
        assert!(!t.present());
        assert_eq!(t.apply(Signal::PrepareForSleep(true)), vec![]);
        assert_eq!(t.apply(Signal::PrepareForSleep(false)), vec![Wake]);
        assert!(t.present());
    }

    #[test]
    fn ekran_kapaliyken_basinda_sayilmaz() {
        let mut t = Tracker::new();
        t.apply(appeared("3", false, true));
        assert_eq!(t.apply(Signal::DisplayChanged(false)), vec![]);
        assert!(!t.present());
        assert_eq!(t.apply(Signal::DisplayChanged(true)), vec![]);
        assert!(t.present());
    }

    #[test]
    fn kullanici_degistirme_varligi_etkiler_olay_uretmez() {
        let mut t = Tracker::new();
        t.apply(appeared("3", false, true));
        assert_eq!(t.apply(Signal::ActiveChanged { id: "3".into(), active: false }), vec![]);
        assert!(!t.present());
    }
}
