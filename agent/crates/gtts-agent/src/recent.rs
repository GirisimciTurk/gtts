//! Son uyarı ve hatalar (bellekte, en fazla 30): "Sorun bildir"de tanılama bilgisine eklenir. Günlük
//! dosyası Windows'ta yalnızca yöneticilere açık olduğundan tepsi okuyamaz; ajan kendi belleğinden verir.

use std::collections::VecDeque;
use std::fmt::Write as _;
use std::sync::Mutex;

use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::Layer;
use tracing_subscriber::layer::Context;

const CAP: usize = 30;
static RECENT: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());

/// WARN ve ERROR olaylarını tek satır olarak saklayan katman.
pub struct RecentWarnings;

impl<S: Subscriber> Layer<S> for RecentWarnings {
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let level = *event.metadata().level();
        // tracing'de ayrıntılı düzey büyüktür: INFO, DEBUG, TRACE atlanır.
        if level > Level::WARN {
            return;
        }
        let mut line = format!("{} {level} ", chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ"));
        event.record(&mut Line(&mut line));
        let mut q = RECENT.lock().unwrap_or_else(|e| e.into_inner());
        if q.len() == CAP {
            q.pop_front();
        }
        q.push_back(line);
    }
}

struct Line<'a>(&'a mut String);

impl Visit for Line<'_> {
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            self.0.push_str(value);
        } else {
            let _ = write!(self.0, " {}={value}", field.name());
        }
    }
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            let _ = write!(self.0, "{value:?}");
        } else {
            let _ = write!(self.0, " {}={value:?}", field.name());
        }
    }
}

/// Saklanan satırlar, eskiden yeniye.
pub fn snapshot() -> Vec<String> {
    RECENT.lock().unwrap_or_else(|e| e.into_inner()).iter().cloned().collect()
}

/// İşletim sistemi adı ve sürümü (ör. "Windows 11 Pro 24H2 (26100)", "CachyOS (6.18.2)").
pub fn os_description() -> String {
    #[cfg(windows)]
    {
        let key = "SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion";
        let read = |n| crate::config::registry::read_hklm_string(key, n);
        let mut ad = read("ProductName").unwrap_or_else(|| "Windows".into());
        // Windows 11 kayıt defterinde hâlâ "Windows 10" yazar; yapı numarası 22000 ve üstü 11'dir.
        let yapi = read("CurrentBuildNumber").unwrap_or_default();
        if yapi.parse::<u32>().is_ok_and(|b| b >= 22000) {
            ad = ad.replacen("Windows 10", "Windows 11", 1);
        }
        let surum = read("DisplayVersion").unwrap_or_default();
        format!("{ad} {surum} ({yapi})").replace("  ", " ")
    }
    #[cfg(not(windows))]
    {
        let ad = std::fs::read_to_string("/etc/os-release")
            .ok()
            .and_then(|s| {
                s.lines()
                    .find_map(|l| l.strip_prefix("PRETTY_NAME=").map(|v| v.trim_matches('"').to_owned()))
            })
            .unwrap_or_else(|| std::env::consts::OS.to_owned());
        let cekirdek = std::fs::read_to_string("/proc/sys/kernel/osrelease").unwrap_or_default();
        format!("{ad} ({})", cekirdek.trim())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracing_subscriber::prelude::*;

    #[test]
    fn yalnizca_uyari_ve_hatalar_saklanir() {
        let sub = tracing_subscriber::registry().with(RecentWarnings);
        tracing::subscriber::with_default(sub, || {
            tracing::info!("bilgi");
            tracing::warn!(surum = "0.1.5", "gönderim başarısız");
            tracing::error!(error = %"bağlantı reddedildi", "ayarlar alınamadı");
        });
        let s = snapshot();
        assert!(s.iter().any(|l| l.contains("WARN gönderim başarısız surum=0.1.5")), "{s:?}");
        assert!(s.iter().any(|l| l.contains("ERROR ayarlar alınamadı error=bağlantı reddedildi")), "{s:?}");
        assert!(!s.iter().any(|l| l.contains("bilgi")));
    }

    #[test]
    fn isletim_sistemi_adi_bos_degil() {
        assert!(!os_description().trim().is_empty());
    }
}
