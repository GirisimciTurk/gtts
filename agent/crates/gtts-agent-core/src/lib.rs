//! SyncHUB ajanının platformdan bağımsız çekirdeği: olay modeli, Zaman Servisi
//! sözleşmesi (`packages/api` ile aynı alanlar) ve çevrimdışı olay kuyruğu.
//!
//! Ajan kural içermez; yalnızca olay türünü ve zamanını toplar ve gönderir.

#[cfg(feature = "client")]
pub mod client;
#[cfg(feature = "errors")]
pub mod errors;
pub mod event;
pub mod ipc;
pub mod presence;
pub mod queue;
pub mod register;
pub mod settings;

use std::time::Duration;

/// Bir gönderimdeki en fazla olay sayısı (sunucu sınırı).
pub const MAX_BATCH: usize = 500;

/// Aktifken HEARTBEAT aralığı.
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// Boşta algılama yoklama aralığı.
pub const IDLE_POLL_INTERVAL: Duration = Duration::from_secs(15);

/// Boşta eşiği (departman bazında sunucudan gelen değerle değiştirilebilir).
pub const DEFAULT_IDLE_THRESHOLD: Duration = Duration::from_secs(15 * 60);

/// Gönderilemeyen olayların yerel kuyrukta saklanma süresi.
pub const QUEUE_RETENTION_DAYS: i64 = 7;
