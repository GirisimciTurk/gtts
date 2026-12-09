//! Windows: bir sürecin ya da oturumun kullanıcı hesabı (SID dizesi, `S-1-5-21-…`). SyncHUB'ın hangi
//! hesaplarda açık olduğu bununla denetlenir (`crate::accounts`).

use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE, LocalFree},
    Security::{
        Authorization::ConvertSidToStringSidW, GetTokenInformation, TOKEN_QUERY, TOKEN_USER,
        TokenUser,
    },
    System::{
        RemoteDesktop::{WTSGetActiveConsoleSessionId, WTSQueryUserToken},
        Threading::{OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION},
    },
};

/// Erişim belirtecinin kullanıcısının SID'i. Belirteç çağıranındır, burada kapatılmaz.
///
/// # Safety
/// `token` TOKEN_QUERY hakkıyla açılmış geçerli bir erişim belirteci olmalı.
unsafe fn token_sid(token: HANDLE) -> Option<String> {
    let mut len = 0u32;
    // SAFETY: önce gereken boyut sorulur; sonra o boyutta, TOKEN_USER hizasına uygun tamponla okunur.
    unsafe {
        GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut len);
        if len == 0 {
            return None;
        }
        let mut buf = vec![0u64; (len as usize).div_ceil(8)];
        if GetTokenInformation(token, TokenUser, buf.as_mut_ptr().cast(), len, &mut len) == 0 {
            return None;
        }
        let user = &*(buf.as_ptr() as *const TOKEN_USER);
        let mut wide: *mut u16 = std::ptr::null_mut();
        if ConvertSidToStringSidW(user.User.Sid, &mut wide) == 0 || wide.is_null() {
            return None;
        }
        let n = (0..).take_while(|&i| *wide.add(i) != 0).count();
        let sid = String::from_utf16_lossy(std::slice::from_raw_parts(wide, n));
        LocalFree(wide.cast());
        Some(sid)
    }
}

/// Sürecin kullanıcı hesabı (tepsi kanalına bağlanan süreç).
pub fn process_account(pid: u32) -> Option<String> {
    // SAFETY: süreç ve belirteç tutamaçları kapatılır.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return None;
        }
        let mut token: HANDLE = std::ptr::null_mut();
        let ok = OpenProcessToken(process, TOKEN_QUERY, &mut token) != 0;
        CloseHandle(process);
        if !ok {
            return None;
        }
        let sid = token_sid(token);
        CloseHandle(token);
        sid
    }
}

/// Oturumun kullanıcı hesabı (servis LocalSystem olarak çalışırken).
pub fn session_account(session: u32) -> Option<String> {
    // SAFETY: belirteç tutamacı kapatılır.
    unsafe {
        let mut token: HANDLE = std::ptr::null_mut();
        if WTSQueryUserToken(session, &mut token) == 0 {
            return None;
        }
        let sid = token_sid(token);
        CloseHandle(token);
        sid
    }
}

/// Fiziksel konsoldaki (ekranın başındaki) oturum; yoksa None.
pub fn console_session() -> Option<u32> {
    // SAFETY: parametresiz, her zaman döner.
    let id = unsafe { WTSGetActiveConsoleSessionId() };
    (id != u32::MAX && id != 0).then_some(id)
}

/// Fiziksel konsoldaki oturumun kullanıcı hesabı (kayıt tamamlandığında ekranın başındaki kişi).
pub fn console_account() -> Option<String> {
    console_session().and_then(session_account)
}
