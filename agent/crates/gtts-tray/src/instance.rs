//! Linux: oturumda tek tepsi. Tepsiyi systemd kullanıcı birimi (graphical-session.target) ve XDG otomatik
//! başlatma (bu hedefi kurmayan masaüstleri) aynı oturumda başlatabilir; ikinci kopya hemen çıkar.
//!
//! `gtts-tray --durum` çalışan tepsiye ana pencereyi ("Bugünüm") açtırır: tepsi alanı olmayan
//! masaüstlerinde (GNOME'da AppIndicator eklentisi yoksa) pencereye ulaşmanın yolu. Tepsi çalışmıyorsa
//! bu komutla açılan süreç tepsi olur ve pencereyi açar.

use std::{
    fs::File,
    io::Write,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    time::Duration,
};

use tokio::{
    io::{AsyncBufReadExt, BufReader},
    net::UnixListener,
    sync::mpsc,
};

use crate::TrayCommand;

/// Kilit ve soket: oturumun çalışma klasöründe (yalnızca kullanıcının erişebildiği `XDG_RUNTIME_DIR`).
fn paths() -> (PathBuf, PathBuf) {
    let dir = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|d| d.is_dir());
    match dir {
        Some(d) => (d.join("gtts-tray.lock"), d.join("gtts-tray.sock")),
        None => {
            // SAFETY: getuid her zaman başarılıdır.
            let uid = unsafe { libc::getuid() };
            let tmp = std::env::temp_dir();
            (tmp.join(format!("gtts-tray-{uid}.lock")), tmp.join(format!("gtts-tray-{uid}.sock")))
        }
    }
}

/// Bu süreç oturumun tepsisi: kilit süreç boyunca tutulur (süreç bitince işletim sistemi bırakır).
pub struct Guard {
    _lock: Option<File>,
    listener: Option<UnixListener>,
}

/// Oturumun tepsisi olmaya çalışır; başka bir tepsi çalışıyorsa None.
pub fn acquire() -> Option<Guard> {
    let (lock_path, socket) = paths();
    let lock = match File::options().create(true).truncate(false).write(true).open(&lock_path) {
        Ok(f) => match f.try_lock() {
            Ok(()) => Some(f),
            Err(std::fs::TryLockError::WouldBlock) => return None,
            Err(std::fs::TryLockError::Error(e)) => {
                tracing::warn!(error = %e, "tek kopya kilidi alınamadı; denetimsiz devam ediliyor");
                None
            }
        },
        Err(e) => {
            tracing::warn!(error = %e, yol = %lock_path.display(), "tek kopya kilidi açılamadı; denetimsiz devam ediliyor");
            None
        }
    };
    Some(Guard { _lock: lock, listener: listen(&socket) })
}

/// İstek soketini açar (kilidi tutan tek süreç olduğu için eski soket dosyası silinebilir).
fn listen(socket: &Path) -> Option<UnixListener> {
    let _ = std::fs::remove_file(socket);
    match UnixListener::bind(socket) {
        Ok(l) => {
            let _ = std::fs::set_permissions(socket, std::fs::Permissions::from_mode(0o600));
            Some(l)
        }
        Err(e) => {
            tracing::warn!(error = %e, yol = %socket.display(), "istek soketi açılamadı; gtts-tray --durum çalışmaz");
            None
        }
    }
}

impl Guard {
    /// Başka süreçlerden gelen istekleri dinler: "durum" satırı ana pencereyi açar.
    pub fn serve(&mut self, cmd: mpsc::UnboundedSender<TrayCommand>) {
        let Some(listener) = self.listener.take() else { return };
        tokio::spawn(async move {
            loop {
                let stream = match listener.accept().await {
                    Ok((s, _)) => s,
                    Err(e) => {
                        tracing::warn!(error = %e, "istek soketi okunamadı");
                        tokio::time::sleep(Duration::from_secs(1)).await;
                        continue;
                    }
                };
                let cmd = cmd.clone();
                tokio::spawn(async move {
                    let mut line = String::new();
                    let read = tokio::time::timeout(Duration::from_secs(5), BufReader::new(stream).read_line(&mut line)).await;
                    if matches!(read, Ok(Ok(_))) && line.trim() == "durum" {
                        let _ = cmd.send(TrayCommand::Panel(None));
                    }
                });
            }
        });
    }
}

/// `--durum`: çalışan tepsiye ana pencereyi açtırır; ulaşılamazsa false.
pub fn request_panel() -> bool {
    let (_, socket) = paths();
    std::os::unix::net::UnixStream::connect(socket).and_then(|mut s| s.write_all(b"durum\n")).is_ok()
}
