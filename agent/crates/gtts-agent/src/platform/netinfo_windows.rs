//! Windows: varsayılan ağ geçidinin MAC adresi (ofis doğrulaması). En düşük metrikli IPv4
//! varsayılan rota (GetIpForwardTable2) ve komşu tablosundaki karşılığı (GetIpNetTable2).
//! Wi-Fi BSSID okunmaz; konum izni gerekmez.

use windows_sys::Win32::{
    NetworkManagement::IpHelper::{FreeMibTable, GetIpForwardTable2, GetIpNetTable2, MIB_IPFORWARD_TABLE2, MIB_IPNET_TABLE2},
    Networking::WinSock::AF_INET,
};

pub fn gateway_mac() -> Option<String> {
    // SAFETY: tablolar sistemce ayrılır, NumEntries kadar satır okunur ve FreeMibTable ile bırakılır.
    unsafe {
        let mut routes: *mut MIB_IPFORWARD_TABLE2 = std::ptr::null_mut();
        if GetIpForwardTable2(AF_INET, &mut routes) != 0 || routes.is_null() {
            return None;
        }
        let rows = std::slice::from_raw_parts((*routes).Table.as_ptr(), (*routes).NumEntries as usize);
        let best = rows
            .iter()
            .filter(|r| r.DestinationPrefix.PrefixLength == 0)
            .min_by_key(|r| r.Metric)
            .map(|r| (r.InterfaceIndex, r.NextHop.Ipv4.sin_addr.S_un.S_addr));
        FreeMibTable(routes.cast());
        let (ifindex, gateway) = best?;
        if gateway == 0 {
            return None;
        }

        let mut table: *mut MIB_IPNET_TABLE2 = std::ptr::null_mut();
        if GetIpNetTable2(AF_INET, &mut table) != 0 || table.is_null() {
            return None;
        }
        let rows = std::slice::from_raw_parts((*table).Table.as_ptr(), (*table).NumEntries as usize);
        let mac = rows
            .iter()
            .find(|r| r.InterfaceIndex == ifindex && r.Address.Ipv4.sin_addr.S_un.S_addr == gateway && r.PhysicalAddressLength == 6)
            .map(|r| r.PhysicalAddress[..6].iter().map(|b| format!("{b:02x}")).collect::<Vec<_>>().join(":"))
            .filter(|m| m != "00:00:00:00:00:00");
        FreeMibTable(table.cast());
        mac
    }
}
