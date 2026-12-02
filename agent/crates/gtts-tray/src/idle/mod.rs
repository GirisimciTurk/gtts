//! Boşta algılama (kullanıcı oturumunda). Şartname v2 → Masaüstü ajanı → Boşta algılama:
//! eşik (varsayılan 15 dk) boyunca girdi yoksa IDLE_START, zamanı son girdinin anıdır; tam ekran
//! video ya da sunum sırasında (uygulamaların uyku engellemesi varken) boşta sayılmaz. Yalnızca
//! "girdi var / yok" bilgisi kullanılır; tuş, fare konumu ya da tıklama sayısı okunmaz.
//!
//! Linux sırası: Wayland `ext-idle-notify-v1` (COSMIC, KDE, wlroots; uyku engellemelerine uyar) →
//! GNOME Mutter IdleMonitor (D-Bus, 15 sn'de bir; GNOME oturum yöneticisinin engellemesine bakılır) →
//! X11 MIT-SCREEN-SAVER (XFCE, MATE, Cinnamon, KDE X11; PowerManagement engellemesine bakılır).
//! Windows: GetLastInputInfo yoklaması, ekran açık kalma isteğine (ES_DISPLAY_REQUIRED) uyar.
//! TODO: macOS (CGEventSource).

use chrono::{DateTime, FixedOffset};
use tokio::sync::{mpsc, watch};

#[cfg(target_os = "linux")]
mod gnome;
#[cfg(target_os = "linux")]
mod wayland;
#[cfg(target_os = "linux")]
mod x11;
#[cfg(windows)]
mod windows;

#[derive(Debug, Clone, PartialEq)]
pub enum IdleChange {
    /// Boşta eşiği aşıldı; değer son girdinin anı.
    Idle(DateTime<FixedOffset>),
    /// Girdi geri geldi.
    Active(DateTime<FixedOffset>),
}

/// Boşta algılayıcıyı başlatır. `threshold_sn` değişince eşik güncellenir.
pub fn spawn(threshold_sn: watch::Receiver<u32>, tx: mpsc::UnboundedSender<IdleChange>) {
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("WAYLAND_DISPLAY").is_some() {
            match wayland::spawn(threshold_sn.clone(), tx.clone()) {
                Ok(()) => {
                    tracing::info!("boşta algılama: Wayland ext-idle-notify");
                    return;
                }
                Err(e) => tracing::info!(error = %e, "Wayland boşta bildirimi yok; GNOME deneniyor"),
            }
        }
        tokio::spawn(async move {
            if gnome::run(threshold_sn.clone(), tx.clone()).await.is_err() && std::env::var_os("DISPLAY").is_some() {
                x11::run(threshold_sn, tx).await;
            }
        });
    }
    #[cfg(windows)]
    tokio::spawn(windows::run(threshold_sn, tx));
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        let _ = (threshold_sn, tx);
        tracing::warn!("bu platformda boşta algılama henüz yok");
    }
}

/// Yoklama yapan arka uçlar için durum makinesi: boşta süresi ve eşikten geçişleri çıkarır
/// (GNOME, X11 ve Windows).
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
#[derive(Debug, Default)]
pub struct PollState {
    idle: bool,
}

#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
impl PollState {
    /// `idle_ms`: son girdiden bu yana geçen süre; `inhibited`: bir uygulama boşta sayılmayı engelliyor.
    pub fn update(&mut self, idle_ms: u64, threshold_ms: u64, inhibited: bool, now: DateTime<FixedOffset>) -> Option<IdleChange> {
        let last_input = now - chrono::TimeDelta::milliseconds(idle_ms as i64);
        if !self.idle && idle_ms >= threshold_ms && !inhibited {
            self.idle = true;
            Some(IdleChange::Idle(last_input))
        } else if self.idle && idle_ms < threshold_ms {
            self.idle = false;
            Some(IdleChange::Active(last_input))
        } else {
            None
        }
    }

    pub fn is_idle(&self) -> bool {
        self.idle
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn esik_gecisleri() {
        let now = DateTime::parse_from_rfc3339("2026-12-01T10:30:00+03:00").unwrap();
        let mut s = PollState::default();
        assert_eq!(s.update(60_000, 900_000, false, now), None);
        // 15 dk girdi yok: son girdi 10:15.
        let idle = s.update(900_000, 900_000, false, now).unwrap();
        assert_eq!(idle, IdleChange::Idle(DateTime::parse_from_rfc3339("2026-12-01T10:15:00+03:00").unwrap()));
        assert_eq!(s.update(1_000_000, 900_000, false, now), None);
        // Girdi 3 sn önce geldi.
        assert_eq!(s.update(3_000, 900_000, false, now), Some(IdleChange::Active(now - chrono::TimeDelta::seconds(3))));
    }

    #[test]
    fn engelleme_varken_bosta_sayilmaz() {
        let now = DateTime::parse_from_rfc3339("2026-12-01T10:30:00+03:00").unwrap();
        let mut s = PollState::default();
        assert_eq!(s.update(2_000_000, 900_000, true, now), None);
        assert!(!s.is_idle());
    }
}
