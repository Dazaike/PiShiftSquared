//! Settings › About: the PiShift mark and name, the version (pressing it copies it), what the app
//! is, OpenCode's MIT license notice and text, and the third-party notices, centred in a 560 pt
//! column.

pub mod notices;

use opencode_i18n::t;
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::Pal;
use rune::{Cursor, El, Icon, TextStyle, Tx, col, el, icon, row, text};

pub use self::notices::{NoticesState, close as close_notices, dialog as notices_dialog};
use crate::host::SettingsHost;

/// `.settings-about-content`: 13 on 20 at 440, -0.04 tracking.
const BODY: TextStyle = TextStyle::new(13.0, 440.0).lh(20.0).tracking(-0.04);

static PISHIFT_MARK: Icon = Icon::svg("pishift-mark", include_str!("../../../../apps/desktop/assets/pishift-mark.svg"));

/// The license PiShift uses OpenCode under.
const OPENCODE_LICENSE: &str = include_str!("../../assets/opencode-license.txt");

fn copy_version(host: &mut dyn SettingsHost, value: &str, tx: &mut Tx) {
    tx.copy(value.to_owned());
    host.mark_copied("settings-about-version", tx);
}

fn open_notices(host: &mut dyn SettingsHost, tx: &mut Tx) {
    notices::open(host, tx);
}

pub fn view<H: SettingsHost + 'static>(s: &H, p: &Pal) -> El {
    let label = t!("settings.about.version", version = crate::build_version());
    let copied = s.is_copied("settings-about-version");
    let copy = label.clone();
    let version_button = row()
        .key("settings-about-version")
        .role("button")
        .label(if copied { t!("common.copied") } else { t!("ui.message.copy") })
        .help(if copied { t!("common.copied") } else { t!("ui.message.copy") })
        .help_above()
        .help_open(copied)
        .h(24.0)
        .my(-2.0)
        .px(6.0)
        .mx(-6.0)
        .radius(4.0)
        .center_y()
        .cursor(Cursor::Pointer)
        .hover_group_focus()
        .hover(p.layer2)
        // The ring follows the hover fill, which reaches past the label (`settings.css`, opencode#65215).
        .focus_default(p)
        .on_press(move |s: &mut H, tx: &mut Tx| copy_version(s, &copy, tx))
        .child(text(label).font(BODY).color(p.muted).group_color(p.text));
    let notices_words = t!("settings.about.notices.title");
    let notices = row()
        .key(notices::TRIGGER_KEY)
        .role("button")
        .label_static(notices_words)
        .cursor(Cursor::Pointer)
        .focus_default(p)
        .hover_group_focus()
        .radius(4.0)
        .on_press(|s: &mut H, tx: &mut Tx| open_notices(s, tx))
        .child(
            col()
                .child(text(notices_words).font(BODY).color(p.muted).group_color(p.text))
                .child(
                    el()
                        .pin(Some(0.0), None, Some(0.0), Some(1.0))
                        .h(1.0)
                        .fill(p.text)
                        .group_opacity(0.0, 1.0),
                ),
        );
    let line = |key: &str, words: &'static str| {
        text(words).key(key.to_owned()).font(BODY).color(p.muted).wrap().align(rune::Align::Center)
    };
    let content = col()
        .key("settings-about-content")
        .w_full()
        .max_w(560.0)
        .pt(80.0)
        .pb(80.0)
        .gap(24.0)
        .items_center()
        .child(icon(&PISHIFT_MARK, 56.0).key("mark"))
        .child(
            col()
                .key("settings-about-intro")
                .items_center()
                .gap(8.0)
                .child(text("PiShift²").role("heading").level(1).font(super::TITLE).color(p.text))
                .child(version_button),
        )
        .child(line("description", t!("rune.settings.about.description")))
        .child(line("opencode", t!("rune.settings.about.opencode")))
        .child(text(OPENCODE_LICENSE).key("settings-about-license").w_full().font(BODY).color(p.faint).wrap())
        .child(notices);
    col().key("settings-about").w_full().px(24.0).items_center().child(content)
}
