//! Settings › Preferences (`settings/general/general.tsx`): Interface layout, Language, Default
//! environment, Auto-accept permissions, Follow-up behavior, Pinch to zoom and Spellcheck, this
//! app's own rows (macOS Option-as-Meta), and the sections plugins put on the page
//! (`PluginSettingsSections page="general"`).

use std::borrow::Cow;

use opencode_i18n::{key, t};
use opencode_ui::keymap::Bind;
use opencode_ui::palette::Pal;
use opencode_ui::popup::PopupHost;
use rune::{El, col};

use super::{header, page_with};
use crate::host::SettingsHost;
use crate::preferences::{self, ChoiceCurrent, ChoiceWrite, PreferenceKey, PreferencePage, PreferenceRow, RowDescription};
use crate::{Choice as _, FollowUp, Settings, StartIn, ThinkingSlider, TitlebarPosition, list};

fn is_macos(_: &Settings, _: &dyn SettingsHost) -> bool {
    cfg!(target_os = "macos")
}

fn current_locale(_: &dyn SettingsHost) -> &str {
    opencode_i18n::locale().id()
}

/// New sessions start in: Default directory names the folder the server reports (`GET /api/location`).
fn start_in_description(st: &Settings, s: &dyn SettingsHost) -> Cow<'static, str> {
    match (st.start_in, s.server_directory()) {
        (StartIn::Directory, Some(dir)) => Cow::Owned(t!("rune.settings.newSession.startIn.directoryDescription", directory = dir)),
        (StartIn::Directory, None) => Cow::Borrowed(t!("rune.settings.newSession.startIn.directoryUnknown")),
        (StartIn::Project, _) => Cow::Borrowed(t!("rune.settings.newSession.startIn.description")),
    }
}

fn follow_up_description(_: &Settings, _: &dyn SettingsHost) -> Cow<'static, str> {
    let strokes = Bind::SubmitAlternate.strokes();
    if strokes.is_empty() {
        return Cow::Borrowed(t!("rune.settings.followUp.unbound"));
    }
    let alternate = opencode_ui::keymap::sequence::sentence(&strokes);
    Cow::Owned(t!("settings.general.row.followUpBehavior.description", keybind = alternate))
}


const fn gen_switch(
    target: &'static str,
    control: &'static str,
    title: opencode_i18n::Key,
    description: opencode_i18n::Key,
    get: fn(&Settings) -> bool,
    write: fn(&mut Settings, bool),
) -> PreferenceRow {
    PreferenceRow::switch(PreferencePage::General, PreferenceKey::new(target, control), title, description, get, write)
}

const fn gen_switch_host(
    target: &'static str,
    control: &'static str,
    title: opencode_i18n::Key,
    description: opencode_i18n::Key,
    get: fn(&Settings) -> bool,
    write: fn(&mut dyn SettingsHost, bool),
) -> PreferenceRow {
    PreferenceRow::switch_host(PreferencePage::General, PreferenceKey::new(target, control), title, description, get, write)
}

const fn gen_choice<C: crate::Choice>(
    target: &'static str,
    control: &'static str,
    title: opencode_i18n::Key,
    description: RowDescription,
    get: fn(&Settings) -> &'static str,
    write: fn(&mut Settings, &str),
) -> PreferenceRow {
    PreferenceRow::choice::<C>(PreferencePage::General, PreferenceKey::new(target, control), title, description, get, write)
}

const fn gen_select(
    target: &'static str,
    control: &'static str,
    title: opencode_i18n::Key,
    description: RowDescription,
    options: fn(&dyn SettingsHost) -> Vec<(String, String)>,
    current: ChoiceCurrent,
    write: ChoiceWrite,
) -> PreferenceRow {
    PreferenceRow::select(PreferencePage::General, PreferenceKey::new(target, control), title, description, options, current, write)
}

/// Primary General section switch and choice rows in rendered order.
pub(crate) const MAIN_PREFERENCES: &[PreferenceRow] = &[
    gen_select(
        "settings-language",
        "settings-language-select",
        key!("settings.general.row.language.title"),
        RowDescription::Static(key!("settings.general.row.language.description")),
        |_| opencode_i18n::locales().iter().map(|l| (l.id().to_owned(), l.label().to_owned())).collect(),
        ChoiceCurrent::Borrowed(current_locale),
        ChoiceWrite::Host(|s, id, _| s.set_language(id)),
    )
    .omit_search_description(),
    gen_choice::<StartIn>("settings-new-session-start", "settings-new-session-start-select", key!("rune.settings.newSession.startIn.title"), RowDescription::Dynamic(start_in_description), |s| s.start_in.name(), |x, id| x.start_in = StartIn::parse(Some(id)))
        .search_description(key!("rune.settings.newSession.startIn.description"))
        .keywords("new session start project default directory folder"),
    gen_switch_host("settings-auto-accept-permissions", "auto-accept-switch", key!("command.permissions.autoaccept.enable"), key!("settings.permissions.autoAccept.default.description"), |s| s.auto_accept, |s, on| s.set_auto_accept(on))
        .keywords("permissions approve allow auto accept default"),
    gen_choice::<FollowUp>("settings-follow-up-behavior", "settings-follow-up-behavior-select", key!("settings.general.row.followUpBehavior.title"), RowDescription::Dynamic(follow_up_description), |s| s.follow_up.name(), |x, id| x.follow_up = FollowUp::parse(Some(id)))
        .keywords("queue steer follow up")
        .omit_search_description(),
    gen_choice::<ThinkingSlider>("settings-thinking-slider", "settings-thinking-slider-select", key!("pishift.settings.thinkingSlider.title"), RowDescription::Static(key!("pishift.settings.thinkingSlider.description")), |s| s.thinking_slider.name(), |x, id| x.thinking_slider = ThinkingSlider::parse(Some(id)))
        .keywords("thinking effort slider tall wide vertical horizontal"),
    // Moved below Follow-up behavior (`packages/app/src/settings/general/general.tsx:327-337`, `opencode#67951`).
    gen_switch("settings-shared-side-panel", "shared-side-panel-switch", key!("settings.general.row.sharedSidePanel.title"), key!("settings.general.row.sharedSidePanel.description"), |s| s.shared_side_panel, |x, on| x.shared_side_panel = on)
        .keywords("right side panel review sidebar persist keep open sessions switch"),
    PreferenceRow::switch_host_tx(
        PreferencePage::General,
        PreferenceKey::new("settings-pinch-zoom", "pinch-zoom-switch"),
        key!("settings.general.row.pinchZoom.title"),
        key!("settings.general.row.pinchZoom.description"),
        |s| s.pinch_zoom,
        |s, on, tx| s.set_pinch_zoom(on, tx),
    )
    .omit_search_description(),
    gen_switch("settings-spellcheck", "spellcheck-switch", key!("settings.general.row.spellcheck.title"), key!("settings.general.row.spellcheck.description"), |s| s.spellcheck, |x, on| x.spellcheck = on)
        .keywords("spelling spell check dictionary")
        .omit_search_description(),
    #[cfg(windows)]
    gen_switch(
        "settings-close-to-tray",
        "close-to-tray-switch",
        key!("rune.settings.general.row.closeToTray.title"),
        key!("rune.settings.general.row.closeToTray.description"),
        |s| s.close_to_tray,
        |x, on| x.close_to_tray = on,
    )
    .keywords("close minimize hide tray background taskbar notification area windows")
    .omit_search_description(),
    gen_switch("settings-mobile-titlebar-bottom", "mobile-titlebar-bottom-switch", key!("settings.general.row.mobileTitlebarBottom.title"), key!("settings.general.row.mobileTitlebarBottom.description"), |s| s.mobile_titlebar == TitlebarPosition::Bottom, |x, on| x.mobile_titlebar = if on { TitlebarPosition::Bottom } else { TitlebarPosition::Top })
        .visible(|_, s| s.narrow())
        .unindexed(),
];

/// Platform-specific terminal switch rendered below the other rows.
pub(crate) const TAIL_PREFERENCES: &[PreferenceRow] = &[
    gen_switch("terminal-option-meta", "terminal-option-meta-switch", key!("rune.settings.general.row.terminalOptionMeta.title"), key!("rune.settings.general.row.terminalOptionMeta.description"), |s| s.terminal_option_meta, |x, on| x.terminal_option_meta = on)
        .keywords("terminal option alt meta esc keyboard")
        .visible(is_macos)
        .omit_search_description(),
];

#[inline(never)]
fn general_section_frame(s: &dyn SettingsHost, p: &Pal, rows: Vec<(&str, El)>) -> El {
    let rows = super::rows(s, p, 20.0, rows);
    super::section(p, "settings-general-section", Some(t!("settings.general.section.general")), list(p, "settings-list", rows))
}

#[inline(never)]
fn build_general_section<H: SettingsHost + PopupHost + 'static>(s: &H, p: &Pal) -> El {
    let mut rows = super::sidebar_nav::rows(s, p);
    preferences::push_rows(s, p, MAIN_PREFERENCES, &mut rows);
    preferences::push_rows(s, p, TAIL_PREFERENCES, &mut rows);
    general_section_frame(s, p, rows)
}

#[inline(never)]
fn general_page_frame(p: &Pal, general: El, timeline: El, plugins: Vec<El>) -> El {
    let body = col().w_full().gap(32.0).child(general).child(timeline).children(plugins);
    page_with(p, "settings-general-page", header(p, t!("settings.tab.preferences"), t!("settings.preferences.description")), body, true)
}

#[inline(never)]
pub fn view<H: SettingsHost + PopupHost + 'static>(s: &H, p: &Pal) -> El {
    let shared_inputs = (
        super::pal_key(p),
        (crate::rows_wrap(), crate::compact()),
        opencode_i18n::locale().id(),
        opencode_ui::scroller::device_scale().to_bits(),
        (opencode_ui::style::touch_controls(), opencode_ui::style::hover_none(), opencode_ui::style::settled_software()),
    );
    let general_inputs = (
        shared_inputs,
        s.narrow(),
        s.server_directory(),
        opencode_ui::keymap::overrides::version(),
    );
    // Isolate native Preferences and Timeline sections from contributed plugin sections so
    // background plugin updates rebuild only their own small card.
    let general = rune::region_with("settings-general-section", general_inputs, || build_general_section(s, p));
    let timeline = rune::region_with("settings-timeline-section", shared_inputs, || super::timeline::section(s, p));
    general_page_frame(p, general, timeline, s.plugin_sections_for_page(p, "general"))
}
