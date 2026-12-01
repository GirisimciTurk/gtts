//! GTTS ajanı — pencere süreci. Tepsi uygulaması bir pencere gerektiğinde bu süreci başlatır
//! (`gtts-ui <pencere>`); pencere kapanınca süreç biter. Böylece web motoru (WebKitGTK/WebView2)
//! yalnızca pencere açıkken bellekte durur; bekleme halinde iki süreç toplamı 60 MB sınırının altında
//! kalır (şartname v2 → Aşamalar → 1. aşama kabul kriterleri).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{WebviewUrl, WebviewWindowBuilder};

/// Açılabilecek pencereler: (ad, başlık, genişlik, yükseklik).
const WINDOWS: &[(&str, &str, f64, f64)] = &[("hakkinda", "GTTS hakkında", 420.0, 220.0)];

fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();
    let name = std::env::args().nth(1).unwrap_or_else(|| "hakkinda".into());
    let Some(&(id, title, width, height)) = WINDOWS.iter().find(|w| w.0 == name) else {
        eprintln!("bilinmeyen pencere: {name}");
        std::process::exit(2);
    };

    tauri::Builder::default()
        .setup(move |app| {
            WebviewWindowBuilder::new(app, id, WebviewUrl::App(format!("index.html#{id}").into()))
                .title(title)
                .inner_size(width, height)
                .resizable(false)
                .always_on_top(true)
                .center()
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("pencere açılamadı");
}
