//! Çevrimdışı olay kuyruğu: olaylar önce yerel SQLite'a yazılır, bağlantı varken gönderilir,
//! sunucu kabul edince silinir. Gönderilemeyenler 7 gün saklanır. Şartname v2 → Çevrimdışı çalışma:
//! "Olaylar önce yerel, şifreli bir SQLite kuyruğuna yazılır."
//!
//! Şifreleme satır düzeyindedir: olay türü ve zamanı XChaCha20-Poly1305 ile şifrelenir (rastgele
//! 24 baytlık nonce; olay kimliği ek doğrulama verisi olarak satıra bağlanır). Açık kalanlar yalnızca
//! rastgele olay kimliği (tekrar yazımı önlemek için) ve gün düzeyinde eklenme tarihi (saklama süresi
//! için). Anahtarı ajan, işletim sisteminin anahtar deposundan sağlar (bkz. `gtts-agent` keystore).
//! SQLCipher yerine bu yol seçildi: üç platformda OpenSSL derleme bağımlılığı gerektirmez.

use std::path::Path;

use chacha20poly1305::{
    XChaCha20Poly1305, XNonce,
    aead::{Aead, Generate, Key, KeyInit, Payload},
};
use chrono::{DateTime, Duration, FixedOffset, Utc};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::event::{AgentEvent, Counter, EventType};

pub const KEY_LEN: usize = 32;

#[derive(Debug, thiserror::Error)]
pub enum QueueError {
    #[error("kuyruk veritabanı hatası: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("kuyruk şifrelenemedi")]
    Encrypt,
}

/// Kuyruk anahtarı (256 bit). Bellekte tutulur, diske yalnızca anahtar deposu yazar.
#[derive(Clone)]
pub struct QueueKey([u8; KEY_LEN]);

impl std::fmt::Debug for QueueKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("QueueKey(…)")
    }
}

impl QueueKey {
    pub fn generate() -> Self {
        let key = Key::<XChaCha20Poly1305>::generate();
        let mut bytes = [0u8; KEY_LEN];
        bytes.copy_from_slice(key.as_slice());
        Self(bytes)
    }

    pub fn from_bytes(bytes: &[u8]) -> Option<Self> {
        bytes.try_into().ok().map(Self)
    }

    pub fn as_bytes(&self) -> &[u8; KEY_LEN] {
        &self.0
    }
}

/// Şifreli kısım: olayın kendisi.
#[derive(Serialize, Deserialize)]
struct Sealed {
    tip: EventType,
    cihaz_zamani: DateTime<FixedOffset>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sayac: Option<Counter>,
}

pub struct Queue {
    conn: Connection,
    cipher: XChaCha20Poly1305,
    /// Çözülemeyen (anahtar değişmiş ya da bozuk) ve atılan satır sayısı.
    discarded: usize,
}

/// Kuyruktan okunan, henüz sunucuya teslim edilmemiş olay.
#[derive(Debug, Clone, PartialEq)]
pub struct Pending {
    pub rowid: i64,
    pub event: AgentEvent,
}

impl Queue {
    pub fn open(path: impl AsRef<Path>, key: &QueueKey) -> Result<Self, QueueError> {
        Self::init(Connection::open(path)?, key)
    }

    pub fn in_memory(key: &QueueKey) -> Result<Self, QueueError> {
        Self::init(Connection::open_in_memory()?, key)
    }

    fn init(conn: Connection, key: &QueueKey) -> Result<Self, QueueError> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = FULL;
             PRAGMA secure_delete = ON;
             CREATE TABLE IF NOT EXISTS kuyruk (
                 rowid      INTEGER PRIMARY KEY,
                 event_uuid TEXT NOT NULL UNIQUE,
                 nonce      BLOB NOT NULL,
                 veri       BLOB NOT NULL,
                 gun        TEXT NOT NULL
             );",
        )?;
        let mut queue = Self {
            conn,
            cipher: XChaCha20Poly1305::new(&Key::<XChaCha20Poly1305>::from(*key.as_bytes())),
            discarded: 0,
        };
        queue.migrate_plaintext()?;
        Ok(queue)
    }

    /// Önceki sürümün düz `events` tablosu varsa kayıtları şifreleyip taşır ve düz veriyi siler.
    fn migrate_plaintext(&mut self) -> Result<(), QueueError> {
        let exists: Option<String> = self
            .conn
            .query_row("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'", [], |r| r.get(0))
            .optional()?;
        if exists.is_none() {
            return Ok(());
        }
        let old: Vec<(String, String, String)> = {
            let mut stmt = self.conn.prepare("SELECT event_uuid, tip, cihaz_zamani FROM events ORDER BY rowid")?;
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<Result<_, _>>()?
        };
        for (uuid, tip, zaman) in old {
            let (Ok(event_uuid), Ok(tip), Ok(cihaz_zamani)) = (
                Uuid::parse_str(&uuid),
                serde_json::from_value::<EventType>(serde_json::Value::String(tip)),
                DateTime::<FixedOffset>::parse_from_rfc3339(&zaman),
            ) else {
                self.discarded += 1;
                continue;
            };
            self.push(&AgentEvent { event_uuid, tip, cihaz_zamani, sayac: None })?;
        }
        // Düz sayfalar dosyada kalmasın.
        self.conn.execute_batch("DROP TABLE events; VACUUM;")?;
        Ok(())
    }

    pub fn push(&self, event: &AgentEvent) -> Result<(), QueueError> {
        let nonce = XNonce::generate();
        let plaintext = serde_json::to_vec(&Sealed { tip: event.tip, cihaz_zamani: event.cihaz_zamani, sayac: event.sayac }).map_err(|_| QueueError::Encrypt)?;
        let uuid = event.event_uuid.to_string();
        let sealed = self
            .cipher
            .encrypt(&nonce, Payload { msg: &plaintext, aad: uuid.as_bytes() })
            .map_err(|_| QueueError::Encrypt)?;
        self.conn.execute(
            "INSERT OR IGNORE INTO kuyruk (event_uuid, nonce, veri, gun) VALUES (?1, ?2, ?3, ?4)",
            params![uuid, nonce.as_slice(), sealed, Utc::now().format("%Y-%m-%d").to_string()],
        )?;
        Ok(())
    }

    /// En eski `limit` olayı sırayla döndürür (silmez). Çözülemeyen satırlar atılır ve sayılır
    /// (`take_discarded`); aksi halde tek bozuk satır bütün gönderimi durdururdu.
    pub fn peek(&mut self, limit: usize) -> Result<Vec<Pending>, QueueError> {
        let rows: Vec<(i64, String, Vec<u8>, Vec<u8>)> = {
            let mut stmt = self.conn.prepare("SELECT rowid, event_uuid, nonce, veri FROM kuyruk ORDER BY rowid LIMIT ?1")?;
            stmt.query_map([limit as i64], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .collect::<Result<_, _>>()?
        };
        let mut out = Vec::with_capacity(rows.len());
        let mut bad = Vec::new();
        for (rowid, uuid, nonce, sealed) in rows {
            match self.open_row(&uuid, &nonce, &sealed) {
                Some(event) => out.push(Pending { rowid, event }),
                None => bad.push(rowid),
            }
        }
        if !bad.is_empty() {
            self.discarded += bad.len();
            self.ack(&bad)?;
        }
        Ok(out)
    }

    fn open_row(&self, uuid: &str, nonce: &[u8], sealed: &[u8]) -> Option<AgentEvent> {
        let nonce = XNonce::try_from(nonce).ok()?;
        let plain = self.cipher.decrypt(&nonce, Payload { msg: sealed, aad: uuid.as_bytes() }).ok()?;
        let s: Sealed = serde_json::from_slice(&plain).ok()?;
        Some(AgentEvent { event_uuid: Uuid::parse_str(uuid).ok()?, tip: s.tip, cihaz_zamani: s.cihaz_zamani, sayac: s.sayac })
    }

    /// Son çağrıdan bu yana atılan çözülemeyen satır sayısı.
    pub fn take_discarded(&mut self) -> usize {
        std::mem::take(&mut self.discarded)
    }

    /// Sunucunun kabul ettiği (ya da tekrar saydığı) olayları siler.
    pub fn ack(&mut self, rowids: &[i64]) -> Result<(), QueueError> {
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare("DELETE FROM kuyruk WHERE rowid = ?1")?;
            for id in rowids {
                stmt.execute([id])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Saklama süresini aşan olayları siler (gün düzeyinde); silinen sayıyı döndürür.
    pub fn purge_older_than(&self, days: i64) -> Result<usize, QueueError> {
        let cutoff = (Utc::now() - Duration::days(days)).format("%Y-%m-%d").to_string();
        Ok(self.conn.execute("DELETE FROM kuyruk WHERE gun < ?1", [cutoff])?)
    }

    /// Bütün kuyruğu boşaltır ve dosyayı küçültür (uzaktan silme: dosya açıkken silinemeyebilir).
    pub fn clear(&self) -> Result<usize, QueueError> {
        let n = self.conn.execute("DELETE FROM kuyruk", [])?;
        self.conn.execute_batch("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);")?;
        Ok(n)
    }

    pub fn len(&self) -> Result<usize, QueueError> {
        Ok(self.conn.query_row("SELECT count(*) FROM kuyruk", [], |r| r.get::<_, i64>(0))? as usize)
    }

    pub fn is_empty(&self) -> Result<bool, QueueError> {
        Ok(self.len()? == 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> QueueKey {
        QueueKey::generate()
    }

    #[test]
    fn push_peek_ack_roundtrip() {
        let mut q = Queue::in_memory(&key()).unwrap();
        let a = AgentEvent::now(EventType::Unlock);
        let b = AgentEvent::now(EventType::Heartbeat);
        q.push(&a).unwrap();
        q.push(&b).unwrap();

        let pending = q.peek(10).unwrap();
        assert_eq!(pending.iter().map(|p| &p.event).collect::<Vec<_>>(), vec![&a, &b]);

        q.ack(&[pending[0].rowid]).unwrap();
        assert_eq!(q.len().unwrap(), 1);
        assert_eq!(q.peek(10).unwrap()[0].event, b);
    }

    #[test]
    fn same_event_is_queued_once() {
        let q = Queue::in_memory(&key()).unwrap();
        let a = AgentEvent::now(EventType::Lock);
        q.push(&a).unwrap();
        q.push(&a).unwrap();
        assert_eq!(q.len().unwrap(), 1);
    }

    #[test]
    fn peek_respects_limit_and_order() {
        let mut q = Queue::in_memory(&key()).unwrap();
        for _ in 0..5 {
            q.push(&AgentEvent::now(EventType::Heartbeat)).unwrap();
        }
        let first = q.peek(2).unwrap();
        assert_eq!(first.len(), 2);
        assert!(first[0].rowid < first[1].rowid);
    }

    fn temp_path() -> (std::path::PathBuf, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("gtts-queue-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        (dir.join("queue.db"), dir)
    }

    #[test]
    fn diskte_olay_turu_ve_zamani_acik_metin_olarak_bulunmaz() {
        let (path, dir) = temp_path();
        let k = key();
        let ev = AgentEvent::now(EventType::IdleStart);
        {
            let q = Queue::open(&path, &k).unwrap();
            q.push(&ev).unwrap();
            q.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
        }
        let bytes = std::fs::read(&path).unwrap();
        let hay = String::from_utf8_lossy(&bytes);
        assert!(!hay.contains("IDLE_START"));
        assert!(!hay.contains(&ev.cihaz_zamani.to_rfc3339()));
        assert_eq!(Queue::open(&path, &k).unwrap().peek(1).unwrap()[0].event, ev);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn yanlis_anahtarla_satirlar_atilir_gonderim_durmaz() {
        let (path, dir) = temp_path();
        Queue::open(&path, &key()).unwrap().push(&AgentEvent::now(EventType::Lock)).unwrap();
        let mut q = Queue::open(&path, &key()).unwrap();
        assert!(q.peek(10).unwrap().is_empty());
        assert_eq!(q.take_discarded(), 1);
        assert!(q.is_empty().unwrap());
        drop(q); // Windows açık dosyayı silmez
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn eski_duz_kuyruk_sifrelenerek_tasinir() {
        let (path, dir) = temp_path();
        // Eski düz kuyrukta açılış sayacı yoktu.
        let ev = AgentEvent { sayac: None, ..AgentEvent::now(EventType::Wake) };
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                "CREATE TABLE events (rowid INTEGER PRIMARY KEY, event_uuid TEXT NOT NULL UNIQUE, tip TEXT NOT NULL, cihaz_zamani TEXT NOT NULL, eklenme TEXT NOT NULL);",
            )
            .unwrap();
            c.execute(
                "INSERT INTO events (event_uuid, tip, cihaz_zamani, eklenme) VALUES (?1, 'WAKE', ?2, ?3)",
                params![ev.event_uuid.to_string(), ev.cihaz_zamani.to_rfc3339(), Utc::now().to_rfc3339()],
            )
            .unwrap();
        }
        let k = key();
        let mut q = Queue::open(&path, &k).unwrap();
        assert_eq!(q.peek(10).unwrap()[0].event, ev);
        drop(q);
        let hay = String::from_utf8_lossy(&std::fs::read(&path).unwrap()).into_owned();
        assert!(!hay.contains("WAKE"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn purge_keeps_recent_events() {
        let q = Queue::in_memory(&key()).unwrap();
        q.push(&AgentEvent::now(EventType::Heartbeat)).unwrap();
        assert_eq!(q.purge_older_than(7).unwrap(), 0);
        assert_eq!(q.len().unwrap(), 1);
    }
}
