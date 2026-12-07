//! Windows tepsi kanalı: named pipe. Yalnızca SYSTEM, yöneticiler ve etkileşimli kullanıcılar
//! erişebilir; uzak istemciler reddedilir. Bağlanan sürecin oturumu ayrıca denetlenir.

use std::{ffi::c_void, os::windows::io::AsRawHandle};

use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use windows_sys::Win32::{
    Foundation::{HANDLE, LocalFree},
    Security::{
        Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1},
        PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
    },
    System::{Pipes::GetNamedPipeClientProcessId, RemoteDesktop::ProcessIdToSessionId},
};

/// SYSTEM ve yöneticiler: tam; etkileşimli kullanıcılar (IU): okuma/yazma.
const SDDL: &str = "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;IU)";

pub fn create(name: &str, first: bool) -> std::io::Result<NamedPipeServer> {
    let sddl: Vec<u16> = SDDL.encode_utf16().chain(std::iter::once(0)).collect();
    let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    // SAFETY: SDDL dizesi NUL ile biter; tanımlayıcı LocalFree ile bırakılır.
    if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), SDDL_REVISION_1, &mut sd, std::ptr::null_mut()) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let mut sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd,
        bInheritHandle: 0,
    };
    // SAFETY: güvenlik öznitelikleri çağrı süresince geçerlidir.
    let server = unsafe {
        ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(name, (&mut sa as *mut SECURITY_ATTRIBUTES).cast::<c_void>())
    };
    // SAFETY: ConvertString… ile ayrılan bellek.
    unsafe { LocalFree(sd) };
    server
}

/// Bağlanan sürecin oturumu ve süreç kimliği; servis oturumu (0) ise None.
pub fn client_session(server: &NamedPipeServer) -> Option<(u32, u32)> {
    let handle = server.as_raw_handle() as HANDLE;
    let mut pid = 0u32;
    let mut session = 0u32;
    // SAFETY: bağlı bir pipe tanıtıcısı ve geçerli çıktı işaretçileri.
    unsafe {
        if GetNamedPipeClientProcessId(handle, &mut pid) == 0 || ProcessIdToSessionId(pid, &mut session) == 0 {
            return None;
        }
    }
    (session != 0).then_some((session, pid))
}
