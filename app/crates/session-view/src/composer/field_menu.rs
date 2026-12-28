//! Composer text-field context menu (`El::field_menu`): extends Rune's built-in text field menu
//! (spelling suggestions, Cut, Copy, Paste, Select All, Spellcheck, Spellcheck Languages) with
//! Undo, Redo, Paste as plain text, Paste as file, platform keyboard shortcut hints, and localized labels across
//! every platform (native macOS/Windows menus, Linux in-window fallback, and web).

use opencode_i18n::t;
use rune::{FieldMenuContext, PopupEntry, PopupItem, PopupMenu, Shortcut, Tx};

use super::ComposerHost;

const UNDO_ID: &str = "composer-undo";
const REDO_ID: &str = "composer-redo";
#[cfg(not(target_arch = "wasm32"))]
const PASTE_ID: &str = "composer-paste";
const PASTE_PLAIN_ID: &str = "composer-paste-plain";
const PASTE_FILE_ID: &str = "composer-paste-file";

fn shortcut(spec: &str) -> Option<Shortcut> {
    spec.parse().ok()
}

fn with_shortcut(item: PopupItem, keys: Option<Shortcut>) -> PopupItem {
    match keys {
        Some(keys) => item.key_equivalent(keys),
        None => item,
    }
}

fn redo_shortcut() -> Option<Shortcut> {
    shortcut(if cfg!(target_os = "windows") { "ctrl+y" } else { "mod+shift+z" })
}

/// `Ctrl+Shift+V` (bound as `PastePlain`, which other fields still honor) pastes as a file here.
fn paste_file_shortcut() -> Option<Shortcut> {
    opencode_ui::keymap::Bind::PastePlain.shortcut().or_else(|| shortcut("mod+shift+v"))
}

/// Customizes Rune's built-in field menu for the session composer while preserving spelling
/// suggestions, Rune's Cut/Copy/Paste selection-aware enablement, and Spellcheck entries.
#[inline]
pub(super) fn build<S: ComposerHost>(s: &mut S, _ctx: &FieldMenuContext, base: PopupMenu) -> PopupMenu {
    let shell = s.composer_shell_mode();
    let edit = s.composer_edit();
    let (undo_len, redo_len) = edit.history_len();
    build_menu(base, undo_len > 0 || edit.preedit().is_some(), redo_len > 0, !edit.text.is_empty(), shell)
}

#[inline(never)]
fn build_menu(base: PopupMenu, can_undo: bool, can_redo: bool, has_text: bool, shell: bool) -> PopupMenu {
    let has_select_all = base.find("select-all").is_some();

    let mut out = PopupMenu::new();
    let mut inserted_undo_redo = false;
    for entry in base.entries() {
        match entry {
            PopupEntry::Item(item) if item.id() == "cut" => {
                if !inserted_undo_redo {
                    out = out
                        .item(with_shortcut(PopupItem::new(UNDO_ID, t!("desktop.menu.undo")).enabled(can_undo), shortcut("mod+z")))
                        .item(with_shortcut(PopupItem::new(REDO_ID, t!("desktop.menu.redo")).enabled(can_redo), redo_shortcut()))
                        .separator();
                    inserted_undo_redo = true;
                }
                out = out.item(with_shortcut(item.clone(), shortcut("mod+x")));
            }
            PopupEntry::Item(item) if item.id() == "copy" => {
                out = out.item(with_shortcut(item.clone(), shortcut("mod+c")));
            }
            PopupEntry::Item(item) if item.id() == "paste" => {
                let can_paste = item.is_enabled();
                #[cfg(not(target_arch = "wasm32"))]
                let paste_item = PopupItem::new(PASTE_ID, t!("desktop.menu.paste")).enabled(can_paste);
                #[cfg(target_arch = "wasm32")]
                let paste_item = item.clone();
                out = out
                    .item(with_shortcut(paste_item, shortcut("mod+v")))
                    .item(PopupItem::new(PASTE_PLAIN_ID, t!("rune.command.edit.pastePlain")).enabled(can_paste))
                    .item(with_shortcut(
                        PopupItem::new(PASTE_FILE_ID, t!("pishift.composer.pasteAsFile")).enabled(can_paste && !shell),
                        paste_file_shortcut(),
                    ));
                if !has_select_all {
                    out = out.item(with_shortcut(
                        PopupItem::new("select-all", t!("desktop.menu.selectAll")).enabled(has_text),
                        shortcut("mod+a"),
                    ));
                }
            }
            PopupEntry::Item(item) if item.id() == "select-all" => {
                out = out.item(with_shortcut(item.clone().enabled(has_text), shortcut("mod+a")));
            }
            PopupEntry::Item(item) => {
                out = out.item(item.clone());
            }
            PopupEntry::Separator => {
                out = out.separator();
            }
            PopupEntry::Submenu { title, menu, enabled } => {
                out = out.submenu_enabled(title.clone(), menu.clone(), *enabled);
            }
            _ => {}
        }
    }
    if let Some(id) = base.selected_id() {
        out = out.selected(id);
    }
    out
}

/// Runs custom composer field-menu items; Rune handles Cut, Copy, Paste, Select All, and
/// Spellcheck natively before delegating here.
pub(super) fn pick<S: ComposerHost>(s: &mut S, id: &str, _ctx: &FieldMenuContext, tx: &mut Tx) {
    match id {
        UNDO_ID => {
            let e = s.composer_edit_mut();
            e.undo();
            e.mark_edited();
            // A menu pick is the only way in, so without this the growth lands as an
            // unprompted snap. A suggestion menu opening or closing still overrides with
            // tx.instant(), the same order PASTE_PLAIN_ID relies on.
            tx.animated();
            s.composer_on_change(tx);
        }
        REDO_ID => {
            let e = s.composer_edit_mut();
            e.redo();
            e.mark_edited();
            tx.animated();
            s.composer_on_change(tx);
        }
        #[cfg(not(target_arch = "wasm32"))]
        PASTE_ID => {
            s.composer_request_paste(tx);
        }
        PASTE_PLAIN_ID => {
            tx.read_clipboard(|s: &mut S, content, tx| {
                if !content.text().is_empty() {
                    let e = s.composer_edit_mut();
                    e.paste(content.text());
                    e.mark_edited();
                    tx.animated();
                    s.composer_on_change(tx);
                }
            });
        }
        PASTE_FILE_ID => {
            tx.read_clipboard(|s: &mut S, content, tx| {
                // Images and copied files are files already.
                if !super::attachments::paste_as_file(s, content, tx) {
                    super::attachments::paste(s, content, tx);
                }
            });
        }
        _ => {}
    }
}