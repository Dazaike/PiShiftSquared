//! "Always show terminal": the Terminal panel tab (the `shelllog` plugin: omp's commands and their
//! output) opens by itself in each session shown while the setting is on. A tab closed by hand stays
//! closed for that session until the setting is flipped or the app restarts.

use std::collections::HashSet;

use rune::Tx;

use crate::{App, Route};

/// Sessions whose Terminal tab has been shown.
pub(crate) static SHOWN: opencode_kernel::Slot<HashSet<String>> = opencode_kernel::Slot::new();

pub(crate) fn poll(app: &mut App) -> bool {
    if !app.settings.shell_log_panel || app.narrow() {
        return false;
    }
    let Route::Session { id, .. } = &*app.route else {
        return false;
    };
    if app.kernel.slots.untracked(&SHOWN).contains(id) {
        return false;
    }
    let id = id.clone();
    if !crate::plugin_host::bridge::requests::panels::show_plugin_tab(app, &id, "shelllog", None) {
        return false;
    }
    app.kernel.slots.get_mut(&SHOWN).insert(id);
    true
}

/// Flips the setting: turning it on opens the tab on the next poll, off closes it here.
pub(crate) fn toggle(app: &mut App, tx: &mut Tx) {
    let on = !app.settings.shell_log_panel;
    app.set_shell_log_panel(on);
    app.kernel.slots.get_mut(&SHOWN).clear();
    if !on {
        app.close_side_tab("shelllog:main", tx);
    }
}
