//! Syntax highlighting for shell calls, open or folded: the command as shell, the code it carries
//! (a heredoc, `-c`, `-e`, `-Command`) as its own language, and which language its output is in
//! when all it prints are source files.

use std::ops::Range;
use std::rc::Rc;

use rune::{Color, El, Span, text};
use rune_kit::syntax::lang_for_path;

use super::console::cached_highlight_spans;
use crate::palette::Pal;
use crate::style::TOOL_CODE;

/// `cmd` highlighted, in `base` where no token has a colour of its own.
/// A command shown beside its row's name: as dim as a thought's preview.
pub(crate) const PREVIEW_OPACITY: f32 = 0.65;

pub(crate) fn ink(p: &Pal, cmd: &str, base: Color) -> El {
    let cmd = cmd.trim_end_matches('\n');
    text(cmd.to_owned()).font(TOOL_CODE).color(base).spans_shared(spans(p, cmd))
}

fn spans(p: &Pal, cmd: &str) -> Rc<[Span]> {
    let shell = cached_highlight_spans(p, cmd, "bash");
    let carried = embedded(cmd);
    if carried.is_empty() {
        return shell;
    }
    let mut out = Vec::new();
    // The shell's own colours between the pieces of other code.
    let clip = |out: &mut Vec<Span>, range: Range<usize>| {
        for span in shell.iter() {
            let (start, end) = ((span.start as usize).max(range.start), (span.end as usize).min(range.end));
            if start < end {
                let mut span = span.clone();
                (span.start, span.end) = (start as u32, end as u32);
                out.push(span);
            }
        }
    };
    let mut from = 0;
    for (range, lang) in carried {
        if range.start < from {
            continue;
        }
        clip(&mut out, from..range.start);
        out.extend(cached_highlight_spans(p, &cmd[range.clone()], lang).iter().map(|span| {
            let mut span = span.clone();
            span.start += range.start as u32;
            span.end += range.start as u32;
            span
        }));
        from = range.end;
    }
    clip(&mut out, from..cmd.len());
    out.into()
}

/// Where `cmd` carries code of another language, in order, and which.
fn embedded(cmd: &str) -> Vec<(Range<usize>, &'static str)> {
    let mut found = Vec::new();
    // A heredoc: the lines after its `<<WORD` up to that word.
    let mut open: Option<(&str, usize, &'static str)> = None;
    let mut at = 0;
    for line in cmd.split_inclusive('\n') {
        let start = at;
        at += line.len();
        if let Some((word, from, lang)) = open {
            if line.trim() == word {
                found.push((from..start, lang));
                open = None;
            }
        } else if let Some((_, after)) = line.split_once("<<") {
            let word = after.trim_start_matches('-').trim_start().trim_start_matches(['\'', '"', '\\']);
            let word = &word[..word.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).unwrap_or(word.len())];
            if !word.is_empty()
                && let Some(lang) = heredoc_lang(line)
            {
                open = Some((word, at, lang));
            }
        }
    }
    if let Some((_, from, lang)) = open {
        found.push((from..cmd.len(), lang));
    }
    // A script given as a quoted argument.
    for flag in ["-Command ", "-c ", "-e "] {
        for (flag_at, _) in cmd.match_indices(flag) {
            let start = flag_at + flag.len();
            let Some(quote @ ('\'' | '"')) = cmd[start..].chars().next() else { continue };
            let command = cmd[..flag_at].rsplit(['\n', ';', '|', '&']).next().unwrap_or_default();
            let Some(lang) = argument_lang(command, flag) else { continue };
            let body = start + 1;
            let end = cmd[body..]
                .match_indices(quote)
                .find(|(i, _)| quote == '\'' || !cmd[..body + i].ends_with('\\'))
                .map_or(cmd.len(), |(i, _)| body + i);
            found.push((body..end, lang));
        }
    }
    found.sort_by_key(|(range, _)| range.start);
    found
}

/// The language of the program `word` runs, such as `python3` or `C:/tools/node.exe`.
fn program_lang(word: &str) -> Option<&'static str> {
    let name = word.rsplit(['/', '\\']).next()?;
    Some(match name.strip_suffix(".exe").unwrap_or(name) {
        "python" | "python3" | "py" => "python",
        "node" | "deno" => "javascript",
        "bun" => "typescript",
        "powershell" | "pwsh" => "powershell",
        "ruby" => "ruby",
        "perl" => "perl",
        "psql" | "sqlite3" | "mysql" => "sql",
        _ => return None,
    })
}

/// A heredoc's language: that of the file it is written to, else of the program fed it.
fn heredoc_lang(line: &str) -> Option<&'static str> {
    let target = line.split_once('>').and_then(|(_, after)| after.trim_start_matches('>').split_whitespace().next());
    target
        .and_then(|file| lang_for_path(file.trim_matches(['\'', '"'])))
        .or_else(|| line.split_whitespace().find_map(program_lang))
}

fn argument_lang(command: &str, flag: &str) -> Option<&'static str> {
    let lang = command.split_whitespace().find_map(program_lang)?;
    let takes = match flag {
        "-Command " => lang == "powershell",
        "-c " => matches!(lang, "python" | "powershell"),
        _ => matches!(lang, "javascript" | "typescript" | "ruby" | "perl"),
    };
    takes.then_some(lang)
}

/// The language `cmd`'s output is in: a diff, or that of the files it prints when they agree.
pub(super) fn output_lang(cmd: &str) -> Option<&'static str> {
    // A heredoc feeds a script, whose words are its own.
    if cmd.contains("<<") {
        return None;
    }
    let mut found = None;
    for command in cmd.split([';', '\n', '|', '&']) {
        let mut words = command.split_whitespace();
        match words.next() {
            Some("git") if matches!(words.next(), Some("diff" | "show")) => return Some("diff"),
            // Writing to a file prints nothing of it (`2>/dev/null` still does).
            Some("cat" | "sed" | "head" | "tail" | "grep" | "rg") if !command.split_whitespace().any(|w| w.starts_with('>')) => {}
            _ => continue,
        }
        for word in words {
            let word = word.trim_matches(['\'', '"']);
            if word.starts_with('-') || !word.contains('.') {
                continue;
            }
            let Some(lang) = lang_for_path(word) else { continue };
            if found.is_some_and(|other| other != lang) {
                return None;
            }
            found = Some(lang);
        }
    }
    found
}
