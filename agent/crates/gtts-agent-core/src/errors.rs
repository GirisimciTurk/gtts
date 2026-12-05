//! Hata kaydı (panelde Sistem → Hatalar): ajan servisinin ve tepsinin WARN/ERROR günlük satırları ile
//! çökmeleri toplanır, aynı hata birleştirilip sayılır ve dakikada bir sunucuya gider
//! (`POST /agent/errors`; tepside ajan üzerinden). Sözleşme: `packages/api/src/errors.ts`.
//!
//! Çökme (panic) anında ağ kullanılamaz: kayıt bir dosyaya yazılır, süreç bir sonraki açılışta onu
//! gönderir. Bellekte en fazla `CAP` ayrı hata tutulur; çevrimdışıyken tekrarlar yalnızca sayılır.

use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tracing::{
    Event, Level, Subscriber,
    field::{Field, Visit},
};
use tracing_subscriber::{Layer, layer::Context};

/// Bellekte tutulan en fazla ayrı hata.
pub const CAP: usize = 100;
/// Bir gönderimdeki en fazla hata (sunucu sınırı).
pub const MAX_BATCH: usize = 50;
const MESSAGE_MAX: usize = 2000;
const FIELD_MAX: usize = 4000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ErrorEntry {
    /// AJAN, TEPSI ya da PENCERE.
    pub kaynak: String,
    /// UYARI, HATA ya da COKME.
    pub duzey: String,
    /// Rust modülü (`gtts_agent::sender`) ya da pencere adı.
    pub bilesen: String,
    pub mesaj: String,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub ayrinti: Map<String, Value>,
    /// İlk görüldüğü an.
    pub zaman: DateTime<Utc>,
    pub adet: u32,
}

/// Birleştirilmiş hatalar. Aynı (düzey, bileşen, ileti) bir kayıttır: adet artar, ayrıntı en sonuncusudur.
pub struct ErrorBuffer {
    kaynak: &'static str,
    entries: Mutex<Vec<ErrorEntry>>,
}

impl ErrorBuffer {
    pub const fn new(kaynak: &'static str) -> Self {
        Self { kaynak, entries: Mutex::new(Vec::new()) }
    }

    pub fn push(&self, duzey: &str, bilesen: &str, mesaj: &str, ayrinti: Map<String, Value>) {
        let mesaj = truncate(mesaj, MESSAGE_MAX);
        let mut list = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(e) = list.iter_mut().find(|e| e.kaynak == self.kaynak && e.duzey == duzey && e.bilesen == bilesen && e.mesaj == mesaj) {
            e.adet = e.adet.saturating_add(1);
            e.ayrinti = ayrinti;
            return;
        }
        if list.len() < CAP {
            list.push(ErrorEntry {
                kaynak: self.kaynak.to_owned(),
                duzey: duzey.to_owned(),
                bilesen: truncate(bilesen, 200),
                mesaj,
                ayrinti,
                zaman: Utc::now(),
                adet: 1,
            });
        }
    }

    /// Gönderilecekleri alır (en fazla `MAX_BATCH`); kalanlar bir sonraki tura kalır.
    pub fn take(&self) -> Vec<ErrorEntry> {
        let mut list = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let n = list.len().min(MAX_BATCH);
        list.drain(..n).collect()
    }

    /// Gönderilemeyenleri geri koyar (aynısı yeniden geldiyse sayılar toplanır).
    pub fn restore(&self, back: Vec<ErrorEntry>) {
        let mut list = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        for b in back {
            if let Some(e) = list.iter_mut().find(|e| e.kaynak == b.kaynak && e.duzey == b.duzey && e.bilesen == b.bilesen && e.mesaj == b.mesaj) {
                e.adet = e.adet.saturating_add(b.adet);
                e.zaman = e.zaman.min(b.zaman);
            } else if list.len() < CAP {
                list.push(b);
            }
        }
    }

    /// Dışarıdan gelen kayıt (pencerelerden ya da çökme dosyasından).
    pub fn add(&self, entry: ErrorEntry) {
        self.restore(vec![entry]);
    }

    pub fn is_empty(&self) -> bool {
        self.entries.lock().unwrap_or_else(|e| e.into_inner()).is_empty()
    }
}

fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_owned();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &s[..end])
}

/// WARN ve ERROR olaylarını `ErrorBuffer`a yazan günlük katmanı. `skip`: bu hedeflerden gelenler
/// alınmaz (ör. hata gönderiminin kendi uyarıları, döngü olmasın).
pub struct CaptureLayer {
    buffer: &'static ErrorBuffer,
    skip: &'static [&'static str],
}

impl CaptureLayer {
    pub fn new(buffer: &'static ErrorBuffer, skip: &'static [&'static str]) -> Self {
        Self { buffer, skip }
    }
}

impl<S: Subscriber> Layer<S> for CaptureLayer {
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let meta = event.metadata();
        let level = *meta.level();
        if level > Level::WARN || self.skip.iter().any(|t| meta.target().starts_with(t)) {
            return;
        }
        let mut v = Fields::default();
        event.record(&mut v);
        if let (Some(file), Some(line)) = (meta.file(), meta.line()) {
            v.fields.insert("kaynak_dosya".into(), Value::String(format!("{file}:{line}")));
        }
        let duzey = if level == Level::ERROR { "HATA" } else { "UYARI" };
        let mesaj = if v.message.is_empty() { meta.name().to_owned() } else { v.message };
        self.buffer.push(duzey, meta.target(), &mesaj, v.fields);
    }
}

#[derive(Default)]
struct Fields {
    message: String,
    fields: Map<String, Value>,
}

impl Visit for Fields {
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            self.message = value.to_owned();
        } else {
            self.fields.insert(field.name().to_owned(), Value::String(truncate(value, FIELD_MAX)));
        }
    }
    fn record_i64(&mut self, field: &Field, value: i64) {
        self.fields.insert(field.name().to_owned(), value.into());
    }
    fn record_u64(&mut self, field: &Field, value: u64) {
        self.fields.insert(field.name().to_owned(), value.into());
    }
    fn record_bool(&mut self, field: &Field, value: bool) {
        self.fields.insert(field.name().to_owned(), value.into());
    }
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        let text = format!("{value:?}");
        if field.name() == "message" {
            self.message = text;
        } else {
            self.fields.insert(field.name().to_owned(), Value::String(truncate(&text, FIELD_MAX)));
        }
    }
}

/// Çökme anında kaydı `path`e yazar (en fazla 5 kayıt tutulur), sonra önceki işleyiciyi çağırır.
pub fn install_panic_hook(kaynak: &'static str, path: PathBuf) {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let mesaj = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| (*s).to_owned())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "panic".into());
        let yer = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        let mut ayrinti = Map::new();
        ayrinti.insert("yer".into(), Value::String(yer.clone()));
        ayrinti.insert("is_parcacigi".into(), Value::String(std::thread::current().name().unwrap_or("?").to_owned()));
        ayrinti.insert("yigin".into(), Value::String(truncate(&std::backtrace::Backtrace::force_capture().to_string(), 12_000)));
        let entry = ErrorEntry {
            kaynak: kaynak.to_owned(),
            duzey: "COKME".into(),
            bilesen: yer.split(':').next().unwrap_or("?").to_owned(),
            mesaj: truncate(&mesaj, MESSAGE_MAX),
            ayrinti,
            zaman: Utc::now(),
            adet: 1,
        };
        let mut all = read_crashes(&path);
        all.push(entry);
        let start = all.len().saturating_sub(5);
        if let Ok(json) = serde_json::to_vec(&all[start..]) {
            let _ = std::fs::write(&path, json);
        }
        previous(info);
    }));
}

fn read_crashes(path: &Path) -> Vec<ErrorEntry> {
    std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// Önceki çalışmanın çökme kayıtlarını okur ve dosyayı siler.
pub fn take_crashes(path: &Path) -> Vec<ErrorEntry> {
    let list = read_crashes(path);
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }
    list
}

/// `POST /agent/errors` gövdesi.
pub fn request_body(hatalar: &[ErrorEntry], surum: &str, isletim_sistemi: &str) -> Value {
    serde_json::json!({ "hatalar": hatalar, "surum": surum, "isletim_sistemi": isletim_sistemi })
}

#[cfg(test)]
mod tests {
    use tracing_subscriber::prelude::*;

    use super::*;

    #[test]
    fn ayni_hata_birlesir_ve_sayilir() {
        static B: ErrorBuffer = ErrorBuffer::new("AJAN");
        let sub = tracing_subscriber::registry().with(CaptureLayer::new(&B, &["gizli"]));
        tracing::subscriber::with_default(sub, || {
            tracing::info!("bilgi alınmaz");
            for i in 0..3 {
                tracing::warn!(deneme = i, error = %"bağlantı reddedildi", "gönderim başarısız");
            }
            tracing::error!("ayarlar alınamadı");
            tracing::warn!(target: "gizli::gonderim", "atlanır");
        });
        let list = B.take();
        assert_eq!(list.len(), 2, "{list:?}");
        assert_eq!((list[0].duzey.as_str(), list[0].mesaj.as_str(), list[0].adet), ("UYARI", "gönderim başarısız", 3));
        assert_eq!(list[0].ayrinti["deneme"], 2, "ayrıntı en sonuncusudur");
        assert_eq!(list[0].ayrinti["error"], "bağlantı reddedildi");
        assert!(list[0].bilesen.starts_with("gtts_agent_core::errors"));
        assert_eq!((list[1].duzey.as_str(), list[1].kaynak.as_str()), ("HATA", "AJAN"));
        assert!(B.is_empty());

        B.restore(list.clone());
        B.restore(list);
        assert_eq!(B.take()[0].adet, 6, "geri konanlar toplanır");
    }

    #[test]
    fn sinir_ve_parti() {
        let b = ErrorBuffer::new("TEPSI");
        for i in 0..CAP + 20 {
            b.push("HATA", "x", &format!("hata {i}"), Map::new());
        }
        assert_eq!(b.take().len(), MAX_BATCH);
        assert_eq!(b.take().len(), CAP - MAX_BATCH);
        assert!(b.take().is_empty());
        let uzun = "ç".repeat(3000);
        b.push("HATA", "x", &uzun, Map::new());
        assert!(b.take()[0].mesaj.len() <= MESSAGE_MAX + 3);
    }

    #[test]
    fn cokme_dosyasi_okunup_silinir() {
        let dir = std::env::temp_dir().join(format!("gtts-cokme-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("cokme.json");
        let e = ErrorEntry {
            kaynak: "AJAN".into(),
            duzey: "COKME".into(),
            bilesen: "src/main.rs".into(),
            mesaj: "beklenmedik".into(),
            ayrinti: Map::new(),
            zaman: Utc::now(),
            adet: 1,
        };
        std::fs::write(&path, serde_json::to_vec(&vec![e.clone()]).unwrap()).unwrap();
        assert_eq!(take_crashes(&path), vec![e]);
        assert!(!path.exists());
        assert!(take_crashes(&path).is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }
}
