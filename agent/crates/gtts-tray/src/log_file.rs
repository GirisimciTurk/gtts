//! Tepsinin günlük dosyası (Windows'ta: `%LOCALAPPDATA%\GTTS\tray.log`). Windows'ta tepsinin konsolu
//! yok; destek için son kayıtlar burada durur. Dosya en fazla 1 MB olur: dolunca `tray.log.1` olarak
//! saklanır (bir önceki silinir) ve yeni dosya açılır. Linux'ta günlük standart çıktıya (journal) gider.

use std::{
    fs::{File, OpenOptions},
    io::{self, Write},
    path::PathBuf,
    sync::Mutex,
};

/// Günlük dosyasının en büyük boyutu (bayt).
pub const MAX: u64 = 1024 * 1024;

pub struct LogFile {
    path: PathBuf,
    max: u64,
    /// Açık dosya ve boyutu.
    state: Mutex<Option<(File, u64)>>,
}

impl LogFile {
    pub fn open(path: PathBuf, max: u64) -> io::Result<Self> {
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        let size = file.metadata()?.len();
        Ok(Self { path, max, state: Mutex::new(Some((file, size))) })
    }

    fn old_path(&self) -> PathBuf {
        let mut p = self.path.clone().into_os_string();
        p.push(".1");
        PathBuf::from(p)
    }

    /// Dosyayı `.1`e taşıyıp yenisini açar; taşınamazsa (başka bir program açık tutuyor) dosyayı boşaltır.
    fn rotate(&self) -> io::Result<File> {
        let old = self.old_path();
        let _ = std::fs::remove_file(&old);
        if std::fs::rename(&self.path, &old).is_ok() {
            OpenOptions::new().create(true).append(true).open(&self.path)
        } else {
            OpenOptions::new().create(true).write(true).truncate(true).open(&self.path)
        }
    }

    fn write_line(&self, buf: &[u8]) -> io::Result<()> {
        let mut state = self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let len = buf.len() as u64;
        let full = state.as_ref().is_some_and(|(_, size)| *size > 0 && size + len > self.max);
        if full || state.is_none() {
            // Windows'ta açık dosya taşınamaz: önce kapatılır.
            *state = None;
            let file = if full { self.rotate()? } else { OpenOptions::new().create(true).append(true).open(&self.path)? };
            let size = file.metadata()?.len();
            *state = Some((file, size));
        }
        let (file, size) = state.as_mut().expect("dosya açık");
        file.write_all(buf)?;
        *size += len;
        Ok(())
    }
}

/// Günlük katmanının yazıcısı: her kayıt tek `write` çağrısıyla gelir; taşıma kayıtların arasında olur.
pub struct LogWriter<'a>(&'a LogFile);

impl Write for LogWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.write_line(buf)?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for LogFile {
    type Writer = LogWriter<'a>;

    fn make_writer(&'a self) -> Self::Writer {
        LogWriter(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dolunca_bir_onceki_saklanir() {
        let dir = std::env::temp_dir().join(format!("gtts-tray-gunluk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("tray.log");
        let log = LogFile::open(path.clone(), 100).unwrap();
        let satir = [b'a'; 40];
        let mut w = LogWriter(&log);
        for _ in 0..2 {
            w.write_all(&satir).unwrap();
        }
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 80);
        // Üçüncü satır sığmaz: dosya .1 olur, yeni dosyada yalnızca bu satır.
        w.write_all(&satir).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 40);
        assert_eq!(std::fs::metadata(dir.join("tray.log.1")).unwrap().len(), 80);
        for _ in 0..3 {
            w.write_all(&satir).unwrap();
        }
        // Yalnızca bir önceki saklanır.
        assert_eq!(std::fs::metadata(dir.join("tray.log.1")).unwrap().len(), 80);
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 80);
        assert!(!dir.join("tray.log.1.1").exists());
        // Yeniden açılınca boyut dosyadan okunur.
        drop(log);
        let log = LogFile::open(path.clone(), 100).unwrap();
        LogWriter(&log).write_all(&satir).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 40);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
