//! Linux tepsi simgesi: StatusNotifierItem (KDE, COSMIC, GNOME'da AppIndicator eklentisiyle).
//! GTK ya da web motoru yüklemez; D-Bus üzerinden simge ve menü yayımlar.

use gtts_agent_core::ipc::Status;
use ksni::{
    Icon, MenuItem, ToolTip,
    menu::StandardItem,
};
use tokio::sync::mpsc;

use crate::TrayCommand;

pub struct GttsTray {
    pub status: Option<Status>,
    pub meeting_open: bool,
    pub cmd: mpsc::UnboundedSender<TrayCommand>,
}

pub fn status_text(status: Option<&Status>) -> &'static str {
    match status {
        None => "GTTS: ajan servisi çalışmıyor",
        Some(s) if !s.toplaniyor => "GTTS: şu an kayıt yapılmıyor",
        Some(s) if !s.sunucuya_bagli => "GTTS: çevrimdışı, kayıtlar bekliyor",
        Some(_) => "GTTS: kayıt yapılıyor",
    }
}

/// Saat simgesi (ARGB32, ağ bayt sırası). Kayıt yapılmıyorsa gri (şartname: toplama durumu her zaman görünür).
fn clock_icon(size: i32, active: bool) -> Icon {
    let (r, g, b) = if active { (37u8, 99u8, 235u8) } else { (148, 163, 184) };
    let c = (size as f32 - 1.0) / 2.0;
    let radius = size as f32 / 2.0 - 1.0;
    let hand = (size / 12).max(1) as f32 / 2.0;
    let mut data = Vec::with_capacity((size * size * 4) as usize);
    for y in 0..size {
        for x in 0..size {
            let (dx, dy) = (x as f32 - c, y as f32 - c);
            let inside = dx * dx + dy * dy <= radius * radius;
            // Akrep yukarı, yelkovan sağa.
            let on_hand = (dx.abs() <= hand && dy <= 0.0 && -dy <= radius * 0.55) || (dy.abs() <= hand && dx >= 0.0 && dx <= radius * 0.45);
            let px = match (inside, on_hand) {
                (true, true) => [255, 255, 255, 255],
                (true, false) => [255, r, g, b],
                _ => [0, 0, 0, 0],
            };
            data.extend_from_slice(&px);
        }
    }
    Icon { width: size, height: size, data }
}

impl ksni::Tray for GttsTray {
    fn id(&self) -> String {
        "gtts".into()
    }

    fn title(&self) -> String {
        "GTTS".into()
    }

    fn icon_pixmap(&self) -> Vec<Icon> {
        let active = self.status.as_ref().is_some_and(|s| s.toplaniyor);
        vec![clock_icon(22, active), clock_icon(32, active), clock_icon(48, active)]
    }

    fn tool_tip(&self) -> ToolTip {
        ToolTip { title: status_text(self.status.as_ref()).into(), ..Default::default() }
    }

    fn menu(&self) -> Vec<MenuItem<Self>> {
        let connected = self.status.is_some();
        // Kişisel cihazda kayıt yapılmıyorken (mesai dışı, günü kapattıktan sonra) "Güne başla".
        let can_start = self.status.as_ref().is_some_and(|s| s.sahiplik == "KISISEL" && !s.toplaniyor);
        let mut items: Vec<MenuItem<Self>> = vec![
            StandardItem { label: status_text(self.status.as_ref()).into(), enabled: false, ..Default::default() }.into(),
            MenuItem::Separator,
        ];
        if can_start {
            items.push(
                StandardItem {
                    label: "Güne başla".into(),
                    activate: Box::new(|t: &mut Self| {
                        let _ = t.cmd.send(TrayCommand::StartDay);
                    }),
                    ..Default::default()
                }
                .into(),
            );
        }
        items.extend([
            StandardItem {
                label: if self.meeting_open { "Toplantı bitti" } else { "Toplantıya giriyorum…" }.into(),
                enabled: connected,
                activate: Box::new(|t: &mut Self| {
                    let _ = t.cmd.send(TrayCommand::ToggleMeeting);
                }),
                ..Default::default()
            }
            .into(),
            StandardItem {
                label: "Sabah planı…".into(),
                enabled: connected,
                activate: Box::new(|t: &mut Self| {
                    let _ = t.cmd.send(TrayCommand::Plan);
                }),
                ..Default::default()
            }
            .into(),
            StandardItem {
                label: "Akşam raporu / Günü kapat…".into(),
                enabled: connected,
                activate: Box::new(|t: &mut Self| {
                    let _ = t.cmd.send(TrayCommand::Report);
                }),
                ..Default::default()
            }
            .into(),
            StandardItem {
                label: "Saha bildirimi…".into(),
                enabled: connected,
                activate: Box::new(|t: &mut Self| {
                    let _ = t.cmd.send(TrayCommand::FieldDay);
                }),
                ..Default::default()
            }
            .into(),
            MenuItem::Separator,
            StandardItem {
                label: "GTTS hakkında".into(),
                activate: Box::new(|t: &mut Self| {
                    let _ = t.cmd.send(TrayCommand::OpenWindow("hakkinda"));
                }),
                ..Default::default()
            }
            .into(),
        ]);
        items
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn simge_boyutu_ve_renk() {
        let icon = clock_icon(32, true);
        assert_eq!(icon.data.len(), 32 * 32 * 4);
        // Köşe saydam, merkezin solu mavi.
        assert_eq!(&icon.data[0..4], &[0, 0, 0, 0]);
        let i = ((16 * 32 + 6) * 4) as usize;
        assert_eq!(&icon.data[i..i + 4], &[255, 37, 99, 235]);
        let gri = clock_icon(32, false);
        assert_eq!(&gri.data[i..i + 4], &[255, 148, 163, 184]);
    }
}
