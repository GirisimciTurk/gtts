//! Pencere süreçleri (`gtts-ui`, tepsiyle aynı klasörde). Aynı pencere iki kez açılmaz: kişi açık
//! pencereyi yeniden isterse (menü, simge, bildirim) pencere öne gelir; ana pencerede istenen sekmeye
//! geçer. Komutlar pencerenin standart girdisine satır satır yazılır (`odaklan`, `sekme <ad>`).

use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
};

use tokio::{io::AsyncWriteExt, sync::mpsc};

use crate::tray;

/// Pencere süreci "ertele" ile kapanırsa bu kodla çıkar (sabah planı: 30 dk sonra bir kez daha).
pub const EXIT_POSTPONE: i32 = 10;

/// Pencereyi kim istedi.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Opener {
    /// Kişi (menü, simge, bildirim): pencere zaten açıksa öne gelir.
    User,
    /// Tepsi kendiliğinden (ajanın isteği, yoklama): pencere zaten açıksa dokunulmaz.
    Auto,
}

struct Open {
    /// Pencerenin standart girdisine yazılacak satırlar.
    lines: mpsc::UnboundedSender<String>,
    pid: Option<u32>,
}

impl Open {
    /// Komutları pencereye verir. Windows: pencere süreci ön plana geçebilsin (tepsi kişinin tıklamasıyla
    /// bu izne sahip).
    fn send(&self, lines: Vec<String>) {
        if let Some(pid) = self.pid {
            tray::allow_foreground(pid);
        }
        for line in lines {
            let _ = self.lines.send(line);
        }
    }
}

/// Açık pencereler (ada göre).
static OPEN: LazyLock<Mutex<HashMap<String, Open>>> = LazyLock::new(Mutex::default);
/// Kapanışta açık pencere süreçlerini sonlandırır (bkz. `run`).
pub static SHUTDOWN: tokio::sync::Notify = tokio::sync::Notify::const_new();

/// Kendiliğinden açıldığında odağı almayan pencereler: kişi o an başka bir şey yazıyor olabilir.
fn takes_focus(name: &str) -> bool {
    name != "oneri"
}

/// Açık pencereye verilecek komut satırları: ana pencerede sekme (varsa), sonra öne getirme.
fn reopen_lines(data: Option<&serde_json::Value>) -> Vec<String> {
    let sekme = data.and_then(|d| d["sekme"].as_str()).filter(|s| crate::ui_common::is_tab(s));
    sekme.map(|s| format!("sekme {s}\n")).into_iter().chain(std::iter::once("odaklan\n".to_owned())).collect()
}

/// Pencere açıksa öne getirir (true); açık değilse bir şey yapmaz.
pub fn focus(name: &str) -> bool {
    let open = OPEN.lock().expect("kilit");
    open.get(name).inspect(|o| o.send(reopen_lines(None))).is_some()
}

/// Pencere sürecini başlatır; kapanınca çıkış kodunu ve pencerenin verdiği sonucu (standart çıktıdaki
/// JSON) döner. Pencere zaten açıksa None (kişi istediyse pencere öne getirilir).
pub async fn run(name: &str, data: Option<serde_json::Value>, opener: Opener) -> Option<(Option<i32>, Option<serde_json::Value>)> {
    let (tx, rx) = mpsc::unbounded_channel::<String>();
    {
        let mut open = OPEN.lock().expect("kilit");
        if let Some(o) = open.get(name) {
            if opener == Opener::User {
                o.send(reopen_lines(data.as_ref()));
            }
            return None;
        }
        open.insert(name.to_owned(), Open { lines: tx, pid: None });
    }
    let result = spawn_and_wait(name, data, rx).await;
    OPEN.lock().expect("kilit").remove(name);
    Some(result)
}

async fn spawn_and_wait(name: &str, data: Option<serde_json::Value>, mut lines: mpsc::UnboundedReceiver<String>) -> (Option<i32>, Option<serde_json::Value>) {
    let exe = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.join(if cfg!(windows) { "gtts-ui.exe" } else { "gtts-ui" })));
    let Some(exe) = exe else { return (None, None) };
    let mut cmd = tokio::process::Command::new(&exe);
    // Tepsi kapanırken pencere de kapanır: bekleyen çıktı future'ı düşünce süreç sonlandırılır.
    // Standart hata yalnızca pencere beklenmedik biçimde kapanırsa hata kaydına eklenir.
    cmd.arg(name)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    if let Some(d) = data {
        cmd.arg(d.to_string());
    }
    let focus = takes_focus(name);
    if !focus {
        cmd.env("GTTS_ODAK", "0");
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!(error = %e, exe = %exe.display(), "pencere açılamadı");
            return (None, None);
        }
    };
    let pid = child.id();
    if let Some(pid) = pid {
        if focus {
            tray::allow_foreground(pid);
        }
        if let Some(o) = OPEN.lock().expect("kilit").get_mut(name) {
            o.pid = Some(pid);
        }
    }
    // Komut satırları pencere açıkken standart girdiye yazılır; pencere kapanınca (kayıt silinince) biter.
    if let Some(mut stdin) = child.stdin.take() {
        tokio::spawn(async move {
            while let Some(line) = lines.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
            }
        });
    }
    let output = tokio::select! {
        out = child.wait_with_output() => out,
        () = SHUTDOWN.notified() => Err(std::io::Error::other("tepsi kapanıyor")),
    };
    match output {
        Ok(out) => {
            let value = String::from_utf8_lossy(&out.stdout).lines().rev().find_map(|l| serde_json::from_str::<serde_json::Value>(l).ok());
            if !matches!(out.status.code(), Some(0 | EXIT_POSTPONE)) {
                let stderr = String::from_utf8_lossy(&out.stderr);
                let son = stderr.char_indices().rev().nth(3000).map_or(&*stderr, |(i, _)| &stderr[i..]);
                tracing::warn!(pencere = name, durum = %out.status, son_satirlar = son.trim(), "pencere beklenmedik biçimde kapandı");
            }
            (out.status.code(), value)
        }
        Err(e) => {
            tracing::warn!(error = %e, pencere = name, "pencere beklenemedi");
            (None, None)
        }
    }
}

/// Pencereyi açar, sonucunu beklemez.
pub fn open(name: &'static str, data: Option<serde_json::Value>, opener: Opener) {
    tokio::spawn(async move {
        run(name, data, opener).await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acik_pencereye_komutlar() {
        assert_eq!(reopen_lines(None), ["odaklan\n"]);
        assert_eq!(reopen_lines(Some(&serde_json::json!({ "toplanti": false }))), ["odaklan\n"]);
        assert_eq!(reopen_lines(Some(&serde_json::json!({ "sekme": "izinler" }))), ["sekme izinler\n", "odaklan\n"]);
        // Bilinmeyen sekme gönderilmez.
        assert_eq!(reopen_lines(Some(&serde_json::json!({ "sekme": "x y" }))), ["odaklan\n"]);
    }

    #[test]
    fn oneri_odagi_almaz() {
        assert!(!takes_focus("oneri"));
        assert!(takes_focus("mola"));
        assert!(takes_focus("durum"));
    }
}
