//! Çevrimdışı olay kuyruğu: olaylar önce yerel SQLite'a yazılır, bağlantı varken
//! gönderilir, sunucu kabul edince silinir. Gönderilemeyenler 7 gün saklanır.
//!
//! TODO(1. aşama): Kuyruk dosyası şifrelenmeli (SQLCipher; anahtar Windows DPAPI,
//! macOS Keychain ya da Linux Secret Service'ten). Şu an düz SQLite'tır.

use std::path::Path;

use chrono::{DateTime, Duration, FixedOffset, Utc};
use rusqlite::{Connection, params};
use uuid::Uuid;

use crate::event::{AgentEvent, EventType};

#[derive(Debug, thiserror::Error)]
pub enum QueueError {
    #[error("kuyruk veritabanı hatası: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("kuyrukta bozuk kayıt (rowid {rowid}): {reason}")]
    Corrupt { rowid: i64, reason: String },
}

pub struct Queue {
    conn: Connection,
}

/// Kuyruktan okunan, henüz sunucuya teslim edilmemiş olay.
#[derive(Debug, Clone, PartialEq)]
pub struct Pending {
    pub rowid: i64,
    pub event: AgentEvent,
}

impl Queue {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, QueueError> {
        Self::init(Connection::open(path)?)
    }

    pub fn in_memory() -> Result<Self, QueueError> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> Result<Self, QueueError> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = FULL;
             CREATE TABLE IF NOT EXISTS events (
                 rowid        INTEGER PRIMARY KEY,
                 event_uuid   TEXT NOT NULL UNIQUE,
                 tip          TEXT NOT NULL,
                 cihaz_zamani TEXT NOT NULL,
                 eklenme      TEXT NOT NULL
             );",
        )?;
        Ok(Self { conn })
    }

    pub fn push(&self, event: &AgentEvent) -> Result<(), QueueError> {
        self.conn.execute(
            "INSERT OR IGNORE INTO events (event_uuid, tip, cihaz_zamani, eklenme) VALUES (?1, ?2, ?3, ?4)",
            params![
                event.event_uuid.to_string(),
                event.tip.as_str(),
                event.cihaz_zamani.to_rfc3339(),
                Utc::now().to_rfc3339()
            ],
        )?;
        Ok(())
    }

    /// En eski `limit` olayı sırayla döndürür (silmez).
    pub fn peek(&self, limit: usize) -> Result<Vec<Pending>, QueueError> {
        let mut stmt = self
            .conn
            .prepare("SELECT rowid, event_uuid, tip, cihaz_zamani FROM events ORDER BY rowid LIMIT ?1")?;
        let rows = stmt.query_map([limit as i64], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?))
        })?;
        rows.map(|row| {
            let (rowid, uuid, tip, zaman) = row?;
            let corrupt = |reason: String| QueueError::Corrupt { rowid, reason };
            Ok(Pending {
                rowid,
                event: AgentEvent {
                    event_uuid: Uuid::parse_str(&uuid).map_err(|e| corrupt(e.to_string()))?,
                    tip: serde_json::from_value::<EventType>(serde_json::Value::String(tip))
                        .map_err(|e| corrupt(e.to_string()))?,
                    cihaz_zamani: DateTime::<FixedOffset>::parse_from_rfc3339(&zaman)
                        .map_err(|e| corrupt(e.to_string()))?,
                },
            })
        })
        .collect()
    }

    /// Sunucunun kabul ettiği (ya da tekrar saydığı) olayları siler.
    pub fn ack(&mut self, rowids: &[i64]) -> Result<(), QueueError> {
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare("DELETE FROM events WHERE rowid = ?1")?;
            for id in rowids {
                stmt.execute([id])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Saklama süresini aşan olayları siler; silinen sayıyı döndürür.
    pub fn purge_older_than(&self, days: i64) -> Result<usize, QueueError> {
        let cutoff = (Utc::now() - Duration::days(days)).to_rfc3339();
        Ok(self.conn.execute("DELETE FROM events WHERE eklenme < ?1", [cutoff])?)
    }

    pub fn len(&self) -> Result<usize, QueueError> {
        Ok(self.conn.query_row("SELECT count(*) FROM events", [], |r| r.get::<_, i64>(0))? as usize)
    }

    pub fn is_empty(&self) -> Result<bool, QueueError> {
        Ok(self.len()? == 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn push_peek_ack_roundtrip() {
        let mut q = Queue::in_memory().unwrap();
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
        let q = Queue::in_memory().unwrap();
        let a = AgentEvent::now(EventType::Lock);
        q.push(&a).unwrap();
        q.push(&a).unwrap();
        assert_eq!(q.len().unwrap(), 1);
    }

    #[test]
    fn peek_respects_limit_and_order() {
        let q = Queue::in_memory().unwrap();
        for _ in 0..5 {
            q.push(&AgentEvent::now(EventType::Heartbeat)).unwrap();
        }
        let first = q.peek(2).unwrap();
        assert_eq!(first.len(), 2);
        assert!(first[0].rowid < first[1].rowid);
    }

    #[test]
    fn survives_reopen_on_disk() {
        let dir = std::env::temp_dir().join(format!("gtts-queue-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("queue.db");
        let ev = AgentEvent::now(EventType::Sleep);
        Queue::open(&path).unwrap().push(&ev).unwrap();
        assert_eq!(Queue::open(&path).unwrap().peek(1).unwrap()[0].event, ev);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn purge_keeps_recent_events() {
        let q = Queue::in_memory().unwrap();
        q.push(&AgentEvent::now(EventType::Heartbeat)).unwrap();
        assert_eq!(q.purge_older_than(7).unwrap(), 0);
        assert_eq!(q.len().unwrap(), 1);
    }
}
