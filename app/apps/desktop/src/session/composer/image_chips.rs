//! Keeps each attached image and its `Image<n>` chip in the composer together: removing either
//! removes both, and undo or paste bringing a chip back brings its image back.

use opencode_kernel::Slot;
use opencode_kit::model::Attachment;
use opencode_kit::prompt::inline_attachment_key as key;
use rune::TextEdit;
use session_view::composer::ComposerHost as _;

use crate::App;

/// How many removed images, and replaced keys, are remembered for undo.
const REMEMBERED: usize = 8;

#[derive(Default)]
pub(crate) struct ImageLinks {
    /// Images that had a chip at the last tick: an edit that leaves one without removed it.
    seen: Vec<String>,
    /// Images removed with their chips, by the place they had.
    removed: Vec<(usize, Attachment)>,
    /// `(old, new)` keys of images whose bytes changed, for chips that undo restores.
    replaced: Vec<(String, String)>,
    /// The text before the last renumbering made its own undo step, to skip past it.
    unnumbered: Option<String>,
}

pub(crate) static IMAGE_LINKS: Slot<ImageLinks> = Slot::new();

fn is_image(f: &Attachment) -> bool {
    f.mime.starts_with("image/")
}

/// What the composer calls each inline attachment: `Image<n>` for images, else the file name.
pub(crate) fn names(files: &[Attachment]) -> impl Iterator<Item = String> + '_ {
    let mut n = 0;
    files.iter().map(move |f| {
        if is_image(f) {
            n += 1;
            format!("Image{n}")
        } else {
            f.name.clone()
        }
    })
}

/// The attachment pills in the composer: text range and attachment key.
fn chips(edit: &TextEdit) -> Vec<(std::ops::Range<usize>, String)> {
    edit.pills()
        .filter_map(|(range, id)| Some((range, id.strip_prefix("attachment:")?.to_owned())))
        .collect()
}

fn position(s: &App, k: &str) -> Option<usize> {
    s.composer_ext.attach.files.iter().position(|f| key(f) == k)
}

/// The keys of the attached images that have a chip.
fn linked(s: &App) -> Vec<String> {
    let chips = chips(&s.composer);
    s.composer_ext
        .attach
        .files
        .iter()
        .filter(|f| is_image(f))
        .map(key)
        .filter(|k| chips.iter().any(|(_, c)| c == k))
        .collect()
}

/// Puts the chip of the attachment keyed `k` after any selection.
pub(crate) fn add_chip(s: &mut App, k: &str) {
    let attach = &s.composer_ext.attach;
    let pairs: Vec<(String, String)> = attach
        .files
        .iter()
        .map(key)
        .zip(names(&attach.files))
        .chain(attach.paths.iter().map(|p| (opencode_kit::prompt::path_attachment_key(&p.path), p.name.clone())))
        .collect();
    let labels = crate::mentions::attachment_mention_labels(&pairs, &s.composer);
    if let Some(label) = labels.get(k) {
        let at = s.composer.range().1.min(s.composer.text.len());
        crate::mentions::insert_attachment_mention(&mut s.composer, k, label, Some(at..at));
    }
}

/// A file was added to the draft other than by pasting: an image gets its chip.
pub(crate) fn added(s: &mut App) {
    if s.composer_shell_mode() {
        return;
    }
    let Some(k) = s.composer_ext.attach.files.last().filter(|f| is_image(f)).map(key) else { return };
    if !chips(&s.composer).iter().any(|(_, c)| *c == k) {
        add_chip(s, &k);
    }
}

/// Points the pills keyed `old` at the attachment keyed `new`.
pub(crate) fn rekey(s: &mut App, old: &str, new: &str) {
    let old = format!("attachment:{old}");
    if s.composer.pills().any(|(_, id)| id == old) {
        let mut marks = s.composer.marks().to_vec();
        for mark in &mut marks {
            if let rune::Mark::Pill(id) = &mut mark.mark && *id == old {
                *id = format!("attachment:{new}");
            }
        }
        s.composer.set_marks(marks);
    }
}

/// An image's bytes changed in place: its chip follows, now and after an undo.
pub(crate) fn replaced(s: &mut App, old: String, new: String) {
    rekey(s, &old, &new);
    let links = s.kernel.slots.get_mut(&IMAGE_LINKS);
    links.replaced.push((old, new));
    if links.replaced.len() > REMEMBERED {
        links.replaced.remove(0);
    }
}

/// Re-points pills left on a key no attachment has: one replaced since, or one a restored draft
/// saved, whose key held a memory address and so only its byte length still matches.
fn rebind(s: &mut App) -> bool {
    let mut rebound = false;
    for (_, old) in chips(&s.composer) {
        if position(s, &old).is_some() {
            continue;
        }
        let links = s.kernel.slots.untracked(&IMAGE_LINKS);
        if links.removed.iter().any(|(_, f)| key(f) == old) {
            continue;
        }
        let mut newer = old.as_str();
        for _ in 0..links.replaced.len() {
            let Some((_, next)) = links.replaced.iter().rev().find(|(from, _)| from == newer) else { break };
            newer = next;
            if position(s, newer).is_some() {
                break;
            }
        }
        let target = if position(s, newer).is_some() {
            Some(newer.to_owned())
        } else {
            let len = old.strip_prefix("bytes:").and_then(|rest| rest.rsplit(':').next()?.parse::<usize>().ok());
            let taken = chips(&s.composer);
            s.composer_ext
                .attach
                .files
                .iter()
                .filter(|f| is_image(f) && Some(f.bytes.len()) == len)
                .map(key)
                .find(|k| !taken.iter().any(|(_, c)| c == k))
        };
        if let Some(new) = target {
            rekey(s, &old, &new);
            rebound = true;
        }
    }
    rebound
}

fn image_keys<'a>(files: impl IntoIterator<Item = &'a Attachment>) -> Vec<String> {
    files.into_iter().filter(|f| is_image(f)).map(key).collect()
}

/// Numbers the chips of `images` in the order they're sent in, keeping the caret. True when any
/// label changed.
fn renumber(edit: &mut TextEdit, images: &[String]) -> bool {
    let stale: Vec<_> = chips(edit)
        .into_iter()
        .filter_map(|(range, k)| {
            let label = format!("Image{}", images.iter().position(|i| *i == k)? + 1);
            let text = edit.text.get(range.clone())?;
            (text != label && crate::mentions::is_image_label(text)).then_some((range, k, label))
        })
        .collect();
    if stale.is_empty() {
        return false;
    }
    let caret = edit.focus;
    edit.undo_group(|edit| {
        for (range, k, label) in stale.into_iter().rev() {
            edit.replace_with_pill(range, format!("attachment:{k}"), &label);
        }
        let caret = caret.min(edit.text.len());
        edit.set_selection(caret, caret);
    });
    true
}

fn remember(s: &mut App, index: usize, file: Attachment) {
    let links = s.kernel.slots.get_mut(&IMAGE_LINKS);
    links.removed.push((index, file));
    if links.removed.len() > REMEMBERED {
        links.removed.remove(0);
    }
}

fn attachments_changed(s: &mut App) {
    s.kernel.slots.get_mut(&crate::mentions::MENTIONS).invalidate_cache();
    s.suggest_edited();
}

/// Deletes the chips of the attachment keyed `k`, keeping the caret in place.
fn delete_chips(edit: &mut TextEdit, k: &str) {
    let mut caret = edit.focus;
    for (range, c) in chips(edit).into_iter().rev() {
        if c != k {
            continue;
        }
        let (mut a, mut b) = (range.start, range.end);
        // With one of the spaces the chip was inserted between.
        if edit.text[b..].starts_with(' ') && (a == 0 || edit.text[..a].ends_with([' ', '\n'])) {
            b += 1;
        } else if b == edit.text.len() && edit.text[..a].ends_with(' ') {
            a -= 1;
        }
        caret = if caret >= b { caret - (b - a) } else { caret.min(a) };
        edit.set_selection(a, b);
        edit.insert("");
    }
    edit.set_selection(caret, caret);
}

/// Removes the attached image whose card id is `identity`, with its chips; false for other files.
pub(crate) fn remove(s: &mut App, identity: &str) -> bool {
    let files = &s.composer_ext.attach.files;
    let Some(i) = files.iter().position(|f| is_image(f) && session_view::images::identity(f) == identity) else {
        return false;
    };
    let k = key(&files[i]);
    let file = s.composer_ext.attach.files.remove(i);
    let images = image_keys(&s.composer_ext.attach.files);
    // One undo step, so one undo brings the image back.
    if chips(&s.composer).iter().any(|(_, c)| *c == k) {
        s.composer.undo_group(|edit| {
            delete_chips(edit, &k);
            renumber(edit, &images);
        });
    }
    remember(s, i, file);
    attachments_changed(s);
    true
}

/// After the user edits the composer: an image whose chip went is removed, and a chip that came
/// back brings its image. True when the attachments changed.
pub(crate) fn edited(s: &mut App) -> bool {
    let links = s.kernel.slots.untracked(&IMAGE_LINKS);
    if s.composer_ext.attach.files.is_empty() && links.removed.is_empty() {
        return false;
    }
    // Undo only reached the renumbering that followed a deletion: take the deletion back too.
    if links.unnumbered.as_deref() == Some(s.composer.text.as_str()) {
        s.kernel.slots.get_mut(&IMAGE_LINKS).unnumbered = None;
        s.composer.undo();
    }
    let seen = s.kernel.slots.untracked(&IMAGE_LINKS).seen.clone();
    rebind(s);
    let present = chips(&s.composer);
    let mut changed = false;
    for k in &seen {
        if !present.iter().any(|(_, c)| c == k)
            && let Some(i) = position(s, k)
        {
            let file = s.composer_ext.attach.files.remove(i);
            remember(s, i, file);
            changed = true;
        }
    }
    for (_, k) in &present {
        if position(s, k).is_none()
            && let Some(j) = s.kernel.slots.untracked(&IMAGE_LINKS).removed.iter().position(|(_, f)| key(f) == *k)
        {
            let (i, file) = s.kernel.slots.get_mut(&IMAGE_LINKS).removed.remove(j);
            let files = &mut s.composer_ext.attach.files;
            files.insert(i.min(files.len()), file);
            changed = true;
        }
    }
    if changed {
        let before = s.composer.text.clone();
        let images = image_keys(&s.composer_ext.attach.files);
        if renumber(&mut s.composer, &images) {
            s.kernel.slots.get_mut(&IMAGE_LINKS).unnumbered = Some(before);
        }
        attachments_changed(s);
    }
    let seen = linked(s);
    s.kernel.slots.get_mut(&IMAGE_LINKS).seen = seen;
    changed
}

/// Each tick: notes which images have chips, so the next edit can tell what it removed.
pub(crate) fn observe(s: &mut App) -> bool {
    if s.composer_ext.attach.files.is_empty() && s.kernel.slots.untracked(&IMAGE_LINKS).seen.is_empty() {
        return false;
    }
    let rebound = rebind(s);
    let seen = linked(s);
    if s.kernel.slots.untracked(&IMAGE_LINKS).seen != seen {
        s.kernel.slots.get_mut(&IMAGE_LINKS).seen = seen;
    }
    rebound
}
