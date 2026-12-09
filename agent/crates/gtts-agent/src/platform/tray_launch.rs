//! Servis açılınca etkin kullanıcı oturumlarında tepsi (gtts-tray.exe) çalışmıyorsa o oturumun
//! kullanıcısı adına başlatılır. Tepsi oturum açılışında HKLM Run ile de başlar; bu, oturum açıkken
//! olan durumlar içindir:
//! - Kurulum ve yükseltme: MSI tepsiyi kapatır (util:CloseApplication), yeni servis yeniden başlatır.
//!   Olmazsa boşta algılama (IDLE_START/IDLE_END) çalışan yeniden oturum açana kadar yapılmaz.
//! - Servis çökerek yeniden başladığında tepsi de kapanmışsa.
//! - Mesai penceresinde tepsi kapatılmışsa (Görev Yöneticisi'nden sonlandırma) ya da mesai dışında
//!   "Çıkış"la kapanmışsa mesai başlayınca: ajan 30 sn'de bir bakar (main.rs).
//!
//! Tepsi oturum başına tek kopya çalışır (Local\GttsTepsi kilidi); Run ile aynı anda başlarsa biri
//! kendiliğinden kapanır.

use std::{ffi::OsStr, os::windows::ffi::OsStrExt, path::Path};

use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE},
    System::{
        Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS},
        Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock},
        RemoteDesktop::{
            ProcessIdToSessionId, WTS_CURRENT_SERVER_HANDLE, WTS_SESSION_INFOW, WTSActive, WTSEnumerateSessionsW, WTSFreeMemory,
            WTSQueryUserToken,
        },
        Threading::{CREATE_UNICODE_ENVIRONMENT, CreateProcessAsUserW, PROCESS_INFORMATION, STARTUPINFOW},
    },
};

const TRAY_EXE: &str = "gtts-tray.exe";

/// Ajan Windows servisi olarak mı çalışıyor: başka bir oturumda süreç başlatmak LocalSystem yetkisi
/// ister; komut satırından çalışırken mesai içi yeniden başlatma denenmez.
pub static SERVICE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(std::iter::once(0)).collect()
}

/// Etkin (kullanıcısı oturum açmış) oturumlar; servis oturumu (0) hariç.
fn active_sessions() -> Vec<u32> {
    let mut list: *mut WTS_SESSION_INFOW = std::ptr::null_mut();
    let mut count = 0u32;
    let mut out = Vec::new();
    // SAFETY: dizi `count` elemanlıdır ve WTSFreeMemory ile bırakılır.
    unsafe {
        if WTSEnumerateSessionsW(WTS_CURRENT_SERVER_HANDLE, 0, 1, &mut list, &mut count) == 0 {
            return out;
        }
        for s in std::slice::from_raw_parts(list, count as usize) {
            if s.SessionId != 0 && s.State == WTSActive {
                out.push(s.SessionId);
            }
        }
        WTSFreeMemory(list.cast());
    }
    out
}

/// Tepsinin çalıştığı oturumlar (süreç adına göre).
fn sessions_with_tray() -> Vec<u32> {
    let mut out = Vec::new();
    // SAFETY: anlık görüntü tutamacı döngüden sonra kapatılır; PROCESSENTRY32W boyutu dwSize ile verilir.
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return out;
        }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(snap, &mut e) != 0;
        while ok {
            let len = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
            if String::from_utf16_lossy(&e.szExeFile[..len]).eq_ignore_ascii_case(TRAY_EXE) {
                let mut session = 0u32;
                if ProcessIdToSessionId(e.th32ProcessID, &mut session) != 0 {
                    out.push(session);
                }
            }
            ok = Process32NextW(snap, &mut e) != 0;
        }
        CloseHandle(snap);
    }
    out
}

/// Tepsiyi oturumun kullanıcısı adına, onun masaüstünde ve ortamıyla başlatır.
fn launch(session: u32, exe: &Path) -> std::io::Result<()> {
    let app = wide(exe.as_os_str());
    // CreateProcessAsUserW komut satırını değiştirebilir: yazılabilir kopya.
    let mut cmd = wide(OsStr::new(&format!("\"{}\"", exe.display())));
    let mut desktop = wide(OsStr::new("winsta0\\default"));
    // SAFETY: token ve süreç tutamaçları kapatılır, ortam bloğu bırakılır; dizeler çağrı boyunca yaşar.
    unsafe {
        let mut token: HANDLE = std::ptr::null_mut();
        if WTSQueryUserToken(session, &mut token) == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let mut env: *mut core::ffi::c_void = std::ptr::null_mut();
        let have_env = CreateEnvironmentBlock(&mut env, token, 0) != 0;
        let mut si: STARTUPINFOW = std::mem::zeroed();
        si.cb = size_of::<STARTUPINFOW>() as u32;
        si.lpDesktop = desktop.as_mut_ptr();
        let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
        let ok = CreateProcessAsUserW(
            token,
            app.as_ptr(),
            cmd.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            CREATE_UNICODE_ENVIRONMENT,
            if have_env { env } else { std::ptr::null() },
            std::ptr::null(),
            &si,
            &mut pi,
        ) != 0;
        let err = std::io::Error::last_os_error();
        if have_env {
            DestroyEnvironmentBlock(env);
        }
        CloseHandle(token);
        if !ok {
            return Err(err);
        }
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
    }
    Ok(())
}

/// Tepsisi çalışmayan her etkin oturumda tepsiyi başlatır. Tepsi servisin yanında kurulu değilse
/// (geliştirme) bir şey yapmaz. `accounts` verilirse SyncHUB'ın kapalı olduğu hesapların oturumları atlanır:
/// o hesapta tepsi yalnızca oturum açılışında (HKLM Run) gelir, "Bu hesapta SyncHUB'ı aç"ı gösterir;
/// kapatılırsa yeniden açılmaz.
pub fn ensure_tray_in_sessions(accounts: Option<&crate::accounts::Accounts>) {
    let Some(exe) = std::env::current_exe().ok().map(|p| p.with_file_name(TRAY_EXE)).filter(|p| p.exists()) else {
        return;
    };
    let running = sessions_with_tray();
    let open = |session: u32| {
        accounts.is_none_or(|a| a.is_unbound() || super::account_windows::session_account(session).is_some_and(|acc| a.allows(&acc)))
    };
    for session in active_sessions().into_iter().filter(|s| !running.contains(s) && open(*s)) {
        match launch(session, &exe) {
            Ok(()) => tracing::info!(oturum = session, "tepsi başlatıldı"),
            Err(e) => tracing::warn!(oturum = session, error = %e, "tepsi başlatılamadı"),
        }
    }
}
