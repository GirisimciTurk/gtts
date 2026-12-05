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

use crate::ui_common::{status_text, tr};

/// Tepsi tutamağı (platformdan bağımsız arayüz; bkz. `tray_windows::Tray`).
#[derive(Clone)]
pub struct Tray(ksni::Handle<GttsTray>);

impl Tray {
    pub async fn set_status(&self, status: Option<Status>) {
        self.0.update(|t: &mut GttsTray| t.status = status).await;
    }

    pub async fn set_meeting(&self, open: bool) {
        self.0.update(|t: &mut GttsTray| t.meeting_open = open).await;
    }
}

/// Masaüstü bildirimi (org.freedesktop.Notifications; tepsi simgesi olmasa da çalışır).
pub async fn notify(_tray: Option<&Tray>, baslik: &str, govde: &str) {
    let result = async {
        let conn = zbus::Connection::session().await?;
        let hints: std::collections::HashMap<&str, zbus::zvariant::Value<'_>> = std::collections::HashMap::new();
        conn.call_method(
            Some("org.freedesktop.Notifications"),
            "/org/freedesktop/Notifications",
            Some("org.freedesktop.Notifications"),
            "Notify",
            &("GTTS", 0u32, "dialog-information", baslik, govde, Vec::<&str>::new(), hints, -1i32),
        )
        .await?;
        Ok::<_, zbus::Error>(())
    }
    .await;
    if let Err(e) = result {
        tracing::warn!(error = %e, "masaüstü bildirimi gösterilemedi");
    }
}

pub async fn spawn(cmd: mpsc::UnboundedSender<TrayCommand>) -> Option<Tray> {
    use ksni::TrayMethods;
    match (GttsTray { status: None, meeting_open: false, cmd }).spawn().await {
        Ok(handle) => Some(Tray(handle)),
        Err(e) => {
            tracing::warn!(error = %e, "tepsi simgesi gösterilemedi (StatusNotifierItem yok); boşta algılama çalışmaya devam ediyor");
            None
        }
    }
}

/// ksni ARGB32 (ağ bayt sırası) ister; ortak RGBA simgeden çevrilir.
fn logo_icon(size: u32, active: bool) -> Icon {
    let rgba = crate::ui_common::logo_rgba(size, active);
    let data = rgba.as_chunks::<4>().0.iter().flat_map(|&[r, g, b, a]| [a, r, g, b]).collect();
    Icon { width: size as i32, height: size as i32, data }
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
        crate::ui_common::ICON_SIZES.into_iter().map(|n| logo_icon(n, active)).collect()
    }

    /// Simgeye sol tık: "Bugünüm" paneli (menü sağ tıkla açılır).
    fn activate(&mut self, _x: i32, _y: i32) {
        let _ = self.cmd.send(TrayCommand::Panel);
    }

    fn tool_tip(&self) -> ToolTip {
        ToolTip { title: status_text(self.status.as_ref()).into(), ..Default::default() }
    }

    fn menu(&self) -> Vec<MenuItem<Self>> {
        let connected = self.status.is_some();
        // Kişisel cihazda kayıt yapılmıyorken (mesai dışı, günü kapattıktan sonra) "Güne başla".
        let can_start = crate::ui_common::can_start_day(self.status.as_ref());
        let mut items: Vec<MenuItem<Self>> = vec![
            StandardItem { label: status_text(self.status.as_ref()).into(), enabled: false, ..Default::default() }.into(),
            MenuItem::Separator,
            StandardItem {
                label: tr("Bugünüm…").into(),
                activate: Box::new(|t: &mut Self| {
                    let _ = t.cmd.send(TrayCommand::Panel);
                }),
                ..Default::default()
            }
            .into(),
        ];
        if can_start {
            items.push(
                StandardItem {
                    label: tr("Güne başla").into(),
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
                label: tr(if self.meeting_open { "Toplantı bitti" } else { "Toplantıya giriyorum…" }).into(),
                enabled: connected,
                activate: Box::new(|t: &mut Self| {
                    let _ = t.cmd.send(TrayCommand::ToggleMeeting);
                }),
                ..Default::default()
            }
            .into(),
            StandardItem {
                label: tr("Sabah planı…").into(),
                enabled: connected,
                activate: Box::new(|t: &mut Self| {
                    let _ = t.cmd.send(TrayCommand::Plan);
                }),
                ..Default::default()
            }
            .into(),
            StandardItem {
                label: tr("Akşam raporu / Günü kapat…").into(),
                enabled: connected,
                activate: Box::new(|t: &mut Self| {
                    let _ = t.cmd.send(TrayCommand::Report);
                }),
                ..Default::default()
            }
            .into(),
            StandardItem {
                label: tr("Saha bildirimi…").into(),
                enabled: connected,
                activate: Box::new(|t: &mut Self| {
                    let _ = t.cmd.send(TrayCommand::FieldDay);
                }),
                ..Default::default()
            }
            .into(),
            StandardItem {
                label: tr("İzin talebi…").into(),
                enabled: connected,
                activate: Box::new(|t: &mut Self| {
                    let _ = t.cmd.send(TrayCommand::OpenWindow("izin"));
                }),
                ..Default::default()
            }
            .into(),
            MenuItem::Separator,
            StandardItem {
                label: tr("Hesabım…").into(),
                activate: Box::new(|t: &mut Self| {
                    let _ = t.cmd.send(TrayCommand::OpenWindow("hesap"));
                }),
                ..Default::default()
            }
            .into(),
            StandardItem {
                label: tr("Sorun bildir…").into(),
                enabled: connected,
                activate: Box::new(|t: &mut Self| {
                    let _ = t.cmd.send(TrayCommand::OpenWindow("sorun"));
                }),
                ..Default::default()
            }
            .into(),
            StandardItem {
                label: tr("GTTS hakkında").into(),
                activate: Box::new(|t: &mut Self| {
                    let _ = t.cmd.send(TrayCommand::OpenWindow("hakkinda"));
                }),
                ..Default::default()
            }
            .into(),
        ]);
        // Mesai penceresinde "Çıkış" yoktur.
        if crate::ui_common::can_quit(self.status.as_ref()) {
            items.push(
                StandardItem {
                    label: tr("Çıkış").into(),
                    activate: Box::new(|t: &mut Self| {
                        let _ = t.cmd.send(TrayCommand::Quit);
                    }),
                    ..Default::default()
                }
                .into(),
            );
        }
        items
    }
}
