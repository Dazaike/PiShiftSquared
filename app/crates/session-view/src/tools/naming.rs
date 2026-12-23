//! What a shell row is called, instead of "Shell": the note the model wrote for the command (omp's
//! intent tracing), else a word for what the command does.

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::HashSet;

/// A longer note is cut, so it never pushes its command off the row.
const MAX_CHARS: usize = 48;

pub fn shell_name<'a>(note: Option<&'a str>, command: &str) -> Cow<'a, str> {
    let note = note.and_then(|n| n.lines().map(str::trim).find(|line| !line.is_empty()));
    let Some(note) = note else { return Cow::Borrowed(keyword(command)) };
    let cut = note.char_indices().nth(MAX_CHARS).map(|(at, _)| at);
    let mut chars = note.chars();
    match chars.next() {
        Some(first) if first.is_lowercase() || cut.is_some() => {
            let rest = chars.as_str();
            let mut name: String = first.to_uppercase().collect();
            name.push_str(cut.map_or(rest, |at| rest[..at - first.len_utf8()].trim_end()));
            if cut.is_some() {
                name.push('\u{2026}');
            }
            Cow::Owned(name)
        }
        _ => Cow::Borrowed(note),
    }
}

/// How "Waiting for build" begins, in place of "Waiting for shell".
const WAITING: &str = "Waiting for ";

thread_local! {
    static WAITS: RefCell<HashSet<&'static str>> = RefCell::default();
}

/// The status line's words while command `name` runs, such as "Waiting for build". The line holds
/// `&'static str`s, so each distinct one is kept for good, up to a few hundred.
pub(crate) fn waiting_words(name: &str) -> Option<&'static str> {
    // A command named "Waiting for build" must not read "Waiting for waiting for build".
    let name = ["waiting for ", "waiting on ", "wait for ", "wait on ", "waiting "]
        .iter()
        .find(|lead| name.get(..lead.len()).is_some_and(|head| head.eq_ignore_ascii_case(lead)))
        .map_or(name, |lead| &name[lead.len()..]);
    let mut chars = name.chars();
    let first = chars.next()?;
    // "Build" reads "build"; "API check" stays as it is.
    let words = if chars.clone().next().is_some_and(char::is_lowercase) {
        format!("{WAITING}{}{}", first.to_lowercase(), chars.as_str())
    } else {
        format!("{WAITING}{name}")
    };
    WAITS.with_borrow_mut(|waits| {
        if let Some(&kept) = waits.get(words.as_str()) {
            return Some(kept);
        }
        if waits.len() >= 500 {
            return None;
        }
        let kept: &'static str = words.leak();
        waits.insert(kept);
        Some(kept)
    })
}

/// Whether `words` came from [`waiting_words`].
pub(crate) fn is_waiting_words(words: &str) -> bool {
    words.starts_with(WAITING) && WAITS.with_borrow(|waits| waits.contains(words))
}

/// The weightiest thing a command line does: a build after a `cd`, or before a `grep`, names it.
fn keyword(command: &str) -> &'static str {
    // A heredoc's lines are data, not commands.
    let command = command.split("<<").next().unwrap_or_default();
    let mut best = (0, "Command");
    for part in command.split(['\n', ';', '|', '&']) {
        let mut words = part.split_whitespace().skip_while(|word| {
            matches!(*word, "timeout" | "time" | "nohup" | "sudo" | "env" | "do" | "then")
                || word.parse::<f32>().is_ok()
                || (word.contains('=') && !word.starts_with('-'))
        });
        let Some(program) = words.next() else { continue };
        let program = program.trim_start_matches(['(', '{', '"', '\'']).rsplit(['/', '\\']).next().unwrap_or_default();
        // `gradlew.bat`, `cargo.exe`, `npm.cmd`.
        let program = [".exe", ".bat", ".cmd"].iter().find_map(|end| program.strip_suffix(end)).unwrap_or(program);
        let first = words.next().unwrap_or_default();
        let found = match program {
            "cargo" | "bun" | "npm" | "pnpm" | "yarn" | "pip" | "go" => match first {
                "test" => (6, "Test"),
                "build" => (6, "Build"),
                "check" | "clippy" => (6, "Check"),
                "install" | "add" | "i" => (5, "Install"),
                "run" => match words.next().unwrap_or_default() {
                    script if script.starts_with("typecheck") => (6, "Typecheck"),
                    script if script.starts_with("test") => (6, "Test"),
                    script if script.starts_with("build") => (6, "Build"),
                    _ => (4, "Run"),
                },
                _ => (3, "Run"),
            },
            "pytest" | "jest" | "vitest" => (6, "Test"),
            "tsc" => (6, "Typecheck"),
            "make" | "msbuild" | "gradle" | "gradlew" => (6, "Build"),
            "git" | "gh" => (5, "Git"),
            "sed" if part.split_whitespace().any(|word| word.starts_with("-i")) => (4, "Edit"),
            "python" | "python3" | "node" | "deno" | "powershell" | "pwsh" | "bash" | "sh" => (3, "Script"),
            "curl" | "wget" => (3, "Fetch"),
            "rg" | "grep" | "fd" | "find" | "ag" => (2, "Search"),
            "cat" | "head" | "tail" | "less" | "sed" | "wc" => (1, "Read"),
            "ls" | "tree" | "dir" | "du" | "stat" => (1, "List"),
            "rm" | "rmdir" => (1, "Delete"),
            "mv" => (1, "Move"),
            "cp" => (1, "Copy"),
            "mkdir" => (1, "Create folder"),
            _ => continue,
        };
        if found.0 > best.0 {
            best = found;
        }
    }
    best.1
}
