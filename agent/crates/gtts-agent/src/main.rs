//! GTTS ajanı — sistem süreci.
//!
//! Olayları platform toplayıcılarından alır, yerel kuyruğa yazar ve Zaman Servisine
//! toplu olarak gönderir. Tepsi simgesi ve pencereler ayrı bir kullanıcı sürecinde
//! (Tauri) çalışacaktır; bu süreç onlarla yerel bir kanaldan konuşacaktır.

mod config;
mod platform;
mod sender;

use std::sync::{Arc, Mutex};

use anyhow::Context;
use gtts_agent_core::{
    HEARTBEAT_INTERVAL, QUEUE_RETENTION_DAYS,
    event::{AgentEvent, EventType},
    queue::Queue,
};
use tokio::sync::mpsc;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::from_default_env()).init();

    let config = config::Config::from_env().context("yapılandırma okunamadı")?;
    let queue = Arc::new(Mutex::new(
        Queue::open(&config.queue_path).with_context(|| format!("kuyruk açılamadı: {}", config.queue_path.display()))?,
    ));
    tracing::info!(sunucu = %config.server_url, cihaz = %config.device_id, "ajan başladı");

    let (tx, mut rx) = mpsc::channel::<AgentEvent>(256);
    platform::spawn_collectors(tx.clone());

    // HEARTBEAT: aktifken 5 dakikada bir. TODO: yalnızca kullanıcı aktifken gönder
    // (boşta algılama kullanıcı sürecinden gelince).
    let hb_tx = tx.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(HEARTBEAT_INTERVAL);
        loop {
            tick.tick().await;
            if hb_tx.send(AgentEvent::now(EventType::Heartbeat)).await.is_err() {
                break;
            }
        }
    });

    // Toplayıcılardan gelen her olay önce kuyruğa yazılır.
    let q = queue.clone();
    tokio::spawn(async move {
        while let Some(ev) = rx.recv().await {
            if let Err(e) = q.lock().expect("kuyruk kilidi").push(&ev) {
                tracing::error!(error = %e, "olay kuyruğa yazılamadı");
            }
        }
    });

    let sender = sender::Sender::new(&config)?;
    let mut flush = tokio::time::interval(config.flush_interval);
    let mut purge = tokio::time::interval(std::time::Duration::from_secs(6 * 60 * 60));

    loop {
        tokio::select! {
            _ = flush.tick() => {
                if let Err(e) = sender.flush(&queue).await {
                    tracing::warn!(error = %e, "gönderim başarısız; olaylar kuyrukta bekliyor");
                }
            }
            _ = purge.tick() => {
                match queue.lock().expect("kuyruk kilidi").purge_older_than(QUEUE_RETENTION_DAYS) {
                    Ok(0) => {}
                    Ok(n) => tracing::warn!(silinen = n, "7 günden eski gönderilemeyen olaylar silindi"),
                    Err(e) => tracing::error!(error = %e, "kuyruk temizlenemedi"),
                }
            }
            _ = tokio::signal::ctrl_c() => {
                tracing::info!("durduruluyor");
                let _ = queue.lock().expect("kuyruk kilidi").push(&AgentEvent::now(EventType::AgentStop));
                let _ = sender.flush(&queue).await;
                return Ok(());
            }
        }
    }
}
