//! Linux: tepsi kullanıcının otomatik başlatma klasörüne (`~/.config/autostart/gtts-tray.desktop`)
//! kendi girdisini koyar; masaüstünün "Başlangıç uygulamaları" ekranında (COSMIC, KDE, GNOME Tweaks)
//! SyncHUB görünür. Bu ekranlar yalnızca kullanıcının klasörünü listeler; paket ise yalnızca
//! `/etc/xdg/autostart`'a yazabilir.
//!
//! Girdi paketteki sistem girdisinin aynısıdır ve aynı adı taşır (XDG'de kullanıcınınki sistemdekinin
//! yerine geçer): önce systemd kullanıcı birimini başlatır, yoksa tepsiyi doğrudan açar; oturumda tek
//! tepsi kalır. Dosya varsa (kullanıcı ekrandan kapattıysa `Hidden=true` dahil) dokunulmaz; silinirse
//! bir sonraki açılışta yeniden yazılır. Tepsiyi asıl başlatan systemd birimidir: girdiyi kapatmak
//! mesaideki açılışı engellemez.

use std::path::{Path, PathBuf};

/// Paketteki girdi (`packaging/linux/gtts-tray-autostart.desktop`).
const ENTRY: &str = include_str!("../../../packaging/linux/gtts-tray-autostart.desktop");
const FILE_NAME: &str = "gtts-tray.desktop";

/// `$XDG_CONFIG_HOME/autostart` (yoksa `~/.config/autostart`).
fn dir() -> Option<PathBuf> {
    std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|d| d.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
        .map(|d| d.join("autostart"))
}

/// Girdi yoksa yazar; yazdıysa `true`.
fn ensure_in(dir: &Path) -> std::io::Result<bool> {
    let path = dir.join(FILE_NAME);
    if path.symlink_metadata().is_ok() {
        return Ok(false);
    }
    std::fs::create_dir_all(dir)?;
    // Yarım dosya kalmasın: geçici adla yaz, sonra taşı.
    let tmp = dir.join(format!(".{FILE_NAME}.{}", std::process::id()));
    std::fs::write(&tmp, ENTRY)?;
    std::fs::rename(&tmp, &path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })?;
    Ok(true)
}

pub fn ensure() {
    let Some(dir) = dir() else { return };
    match ensure_in(&dir) {
        Ok(true) => tracing::info!(klasor = %dir.display(), "başlangıç uygulamalarına eklendi"),
        Ok(false) => {}
        Err(e) => tracing::warn!(klasor = %dir.display(), error = %e, "başlangıç uygulamalarına eklenemedi"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn girdi_baslangic_ekraninda_gorunur() {
        assert!(ENTRY.contains("[Desktop Entry]"));
        assert!(ENTRY.contains("Exec="));
        // Başlangıç ekranları NoDisplay/Hidden girdileri göstermez.
        assert!(!ENTRY.lines().any(|l| l.starts_with("NoDisplay=") || l.starts_with("Hidden=")));
    }

    #[test]
    fn yoksa_yazar_varsa_dokunmaz() {
        let dir = std::env::temp_dir().join(format!("gtts-autostart-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(ensure_in(&dir).unwrap());
        assert_eq!(std::fs::read_to_string(dir.join(FILE_NAME)).unwrap(), ENTRY);
        // Kullanıcı ekrandan kapattı: dosya korunur.
        std::fs::write(dir.join(FILE_NAME), "[Desktop Entry]\nHidden=true\n").unwrap();
        assert!(!ensure_in(&dir).unwrap());
        assert!(std::fs::read_to_string(dir.join(FILE_NAME)).unwrap().contains("Hidden=true"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
