//! Sunucu yoklamalarının sıklığı. Kişi bilgisayarın başındayken ve mesaideyken her yoklama kendi
//! aralığıyla (dakikada ya da 5 dakikada bir), değilse 10 dakikada bir yapılır: gece, mesai dışında ve
//! kişi uzaktayken sunucu ve ağ boşuna yorulmaz. Kişi dönünce, menüyü açınca ya da ajan bağlantısı
//! yeniden kurulunca hemen yoklanır (aynı yoklama 15 sn'den sık yapılmaz).

use std::{sync::Arc, time::Duration};

use gtts_agent_core::ipc::Status;
use tokio::{
    sync::{Notify, watch},
    time::Instant,
};

/// Kişi uzaktayken ya da mesai dışında yoklama aralığı.
pub const SLOW: Duration = Duration::from_secs(10 * 60);
/// "Hemen yokla" isteğinde aynı yoklamanın en kısa tekrar aralığı.
const MIN_GAP: Duration = Duration::from_secs(15);
/// Bekleme sırasında koşullara (bilgisayar başında mı, mesaide mi) bu aralıkla yeniden bakılır.
const RECHECK: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub struct Pace {
    active: watch::Receiver<bool>,
    status: watch::Receiver<Option<Status>>,
    poke: Arc<Notify>,
}

/// Yoklama aralığı: hızlıysa işin kendi aralığı, değilse en az `SLOW`.
fn interval(normal: Duration, fast: bool) -> Duration {
    if fast { normal } else { normal.max(SLOW) }
}

impl Pace {
    pub fn new(active: watch::Receiver<bool>, status: watch::Receiver<Option<Status>>) -> Self {
        Self { active, status, poke: Arc::new(Notify::new()) }
    }

    /// Bekleyen bütün yoklamalar hemen yapılsın.
    pub fn poke(&self) {
        self.poke.notify_waiters();
    }

    /// Kişi bilgisayarın başında mı (boşta eşiği aşılmadı).
    pub fn active(&self) -> bool {
        *self.active.borrow()
    }

    fn fast(&self) -> bool {
        self.active() && self.status.borrow().as_ref().is_some_and(|s| s.mesaide)
    }

    /// `last`ta başlayan turdan sonra sıradaki tura kadar bekler: süre dolunca ya da "hemen yokla"
    /// istenince. Tur yoklama yaptıysa (`polled`) "hemen" en az 15 sn sonra geçerlidir; yapmadıysa (ajan
    /// bağlı değildi) bağlantı kurulunca gelen istek beklemeyi hemen bitirir.
    pub async fn wait(&self, normal: Duration, last: Instant, polled: bool) {
        let gap = if polled { MIN_GAP } else { Duration::ZERO };
        loop {
            let left = interval(normal, self.fast()).saturating_sub(last.elapsed());
            if left.is_zero() {
                return;
            }
            tokio::select! {
                () = tokio::time::sleep(left.min(RECHECK)) => {}
                () = self.poke.notified() => if last.elapsed() >= gap { return },
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn yavas_aralik() {
        let dk = |n: u64| Duration::from_secs(n * 60);
        assert_eq!(interval(dk(1), true), dk(1));
        assert_eq!(interval(dk(1), false), dk(10));
        assert_eq!(interval(dk(5), true), dk(5));
        assert_eq!(interval(dk(30), false), dk(30));
    }

    #[tokio::test(start_paused = true)]
    async fn hemen_yokla_ve_aralik() {
        let (active_tx, active) = watch::channel(true);
        let (_status_tx, status) = watch::channel(None);
        let pace = Pace::new(active, status);
        // Ajan bağlı değil (mesai bilinmiyor): yavaş aralık.
        let last = Instant::now();
        let p = pace.clone();
        let bekle = tokio::spawn(async move { p.wait(Duration::from_secs(60), last, true).await });
        tokio::time::sleep(Duration::from_secs(61)).await;
        assert!(!bekle.is_finished(), "mesai dışında 1 dk'da yoklanmaz");
        pace.poke();
        tokio::time::sleep(Duration::from_millis(1)).await;
        assert!(bekle.is_finished(), "hemen yokla");
        // Son yoklamanın üstünden 15 sn geçmediyse "hemen" beklemeyi bitirmez.
        let last = Instant::now();
        let p = pace.clone();
        let bekle = tokio::spawn(async move { p.wait(Duration::from_secs(60), last, true).await });
        tokio::time::sleep(Duration::from_secs(5)).await;
        pace.poke();
        tokio::time::sleep(Duration::from_millis(1)).await;
        assert!(!bekle.is_finished());
        active_tx.send_replace(false);
        tokio::time::sleep(SLOW).await;
        assert!(bekle.is_finished());
        // Tur yoklamadıysa (ajan bağlı değildi) bağlantı kurulunca hemen.
        let last = Instant::now();
        let p = pace.clone();
        let bekle = tokio::spawn(async move { p.wait(Duration::from_secs(60), last, false).await });
        tokio::time::sleep(Duration::from_secs(1)).await;
        pace.poke();
        tokio::time::sleep(Duration::from_millis(1)).await;
        assert!(bekle.is_finished());
    }
}
