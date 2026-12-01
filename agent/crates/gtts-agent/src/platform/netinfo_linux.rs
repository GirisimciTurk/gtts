//! Varsayılan ağ geçidinin MAC adresi (ofis doğrulaması). Şartname v2 → Ofis eşlemesi:
//! Wi-Fi BSSID okunmaz; yalnızca yerel ağın varsayılan ağ geçidinin MAC adresi gönderilir.
//! `/proc/net/route` ve `/proc/net/arp` okunur; yetki gerektirmez.

use std::net::Ipv4Addr;

/// RTF_UP | RTF_GATEWAY
const RTF_GATEWAY: u32 = 0x2;
/// ATF_COM: ARP kaydı tamamlanmış
const ATF_COM: u32 = 0x2;

/// En düşük metrikli varsayılan rota: (arayüz, ağ geçidi).
pub fn default_gateway(route: &str) -> Option<(String, Ipv4Addr)> {
    route
        .lines()
        .skip(1)
        .filter_map(|line| {
            let f: Vec<&str> = line.split_whitespace().collect();
            let (iface, dest, gw, flags, metric) = (f.first()?, f.get(1)?, f.get(2)?, f.get(3)?, f.get(6)?);
            let flags = u32::from_str_radix(flags, 16).ok()?;
            if *dest != "00000000" || flags & RTF_GATEWAY == 0 {
                return None;
            }
            // /proc/net/route adresleri küçük sonlu (little-endian) onaltılık yazar.
            let ip = Ipv4Addr::from(u32::from_str_radix(gw, 16).ok()?.to_le_bytes());
            Some((metric.parse::<u32>().ok()?, iface.to_string(), ip))
        })
        .min_by_key(|(metric, _, _)| *metric)
        .map(|(_, iface, ip)| (iface, ip))
}

/// ARP tablosunda ağ geçidinin MAC adresi (küçük harf, aa:bb:cc:dd:ee:ff).
pub fn arp_mac(arp: &str, ip: Ipv4Addr, iface: &str) -> Option<String> {
    arp.lines().skip(1).find_map(|line| {
        let f: Vec<&str> = line.split_whitespace().collect();
        let flags = u32::from_str_radix(f.get(2)?.trim_start_matches("0x"), 16).ok()?;
        let mac = f.get(3)?.to_ascii_lowercase();
        (f.first()?.parse::<Ipv4Addr>().ok()? == ip
            && f.get(5)? == &iface
            && flags & ATF_COM != 0
            && mac != "00:00:00:00:00:00")
            .then_some(mac)
    })
}

pub fn gateway_mac() -> Option<String> {
    let (iface, ip) = default_gateway(&std::fs::read_to_string("/proc/net/route").ok()?)?;
    arp_mac(&std::fs::read_to_string("/proc/net/arp").ok()?, ip, &iface)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROUTE: &str = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT
wlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0
eth0\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\t0\t0\t0
eth0\t0000000A\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0
";
    const ARP: &str = "IP address       HW type     Flags       HW address            Mask     Device
10.0.0.1         0x1         0x2         A4:5E:60:11:22:33     *        eth0
192.168.1.1      0x1         0x0         00:00:00:00:00:00     *        wlan0
";

    #[test]
    fn en_dusuk_metrikli_varsayilan_rota() {
        assert_eq!(default_gateway(ROUTE), Some(("eth0".into(), Ipv4Addr::new(10, 0, 0, 1))));
        assert_eq!(default_gateway("Iface\tDestination\n"), None);
    }

    #[test]
    fn arp_kaydindan_mac() {
        assert_eq!(arp_mac(ARP, Ipv4Addr::new(10, 0, 0, 1), "eth0").as_deref(), Some("a4:5e:60:11:22:33"));
        // Tamamlanmamış kayıt ve yanlış arayüz sayılmaz.
        assert_eq!(arp_mac(ARP, Ipv4Addr::new(192, 168, 1, 1), "wlan0"), None);
        assert_eq!(arp_mac(ARP, Ipv4Addr::new(10, 0, 0, 1), "wlan0"), None);
    }
}
