//! Windows: tepsi menüsü ve iletişim kutuları (tray-icon/muda) comctl32 v6 işlevlerini adıyla içe aktarır
//! (TaskDialogIndirect, SetWindowSubclass…). v6, uygulama manifestinde Common Controls bağımlılığı
//! yoksa yüklenmez; eski comctl32'de bu işlevler bulunmadığından süreç 0xC0000139 ile açılamaz
//! (Windows 11 sanal makinesinde görüldü). Manifest MSVC bağlayıcısıyla ikiliye gömülür;
//! packaging/windows/build-msi.ps1 bunu denetler. gtts-ui'nin manifestini tauri-build gömer.
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    let windows = std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows");
    let msvc = std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc");
    if windows && msvc {
        println!("cargo:rustc-link-arg-bins=/MANIFEST:EMBED");
        println!(
            "cargo:rustc-link-arg-bins=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' \
             version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'"
        );
    }
}
