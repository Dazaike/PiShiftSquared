//! Claude Sonnet and Opus 5.6 send a thought's summary only once they have finished thinking, with
//! nothing while they do. So the turn's tail counts the seconds the model is waited on, and a
//! thought that lands whole types itself out under the status line, where it stays until the
//! model answers, moves on to its next step or stops. It also keeps the clock beside a turn's first group header, which
//! counts the whole turn. Both clocks are live text: they tick under rows that are not built
//! again. An answered question's card folds once the model goes on to another call.

use opencode_kit::model::{Message, ModelRef, NoticeKind, Part, ToolStatus, Transcript, user_created};
use rune::{El, LiveText, Tx, text};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::TimelineHost;
use crate::detail::{Category, Placement};
use crate::line_reveal::wake::{WakeCell, WakeEvent, apply_wake};
use crate::palette::Pal;
use crate::style::UI;

/// A shorter wait shows no seconds yet.
const WAIT_SECS: i64 = 2;
/// A thought that finished longer ago than this is history, not news.
const FRESH_MS: i64 = 5_000;
/// How often more words are typed. Each word's own fade is drawn every frame, so the text need
/// not be laid out that often.
const STEP_MS: i64 = 100;
/// The least a typed thought stays, however soon the model moves on.
const LINGER_MS: i64 = 5_000;
/// Characters a second: a long thought takes about eight seconds, a short one types no faster
/// than the eye follows.
const TYPE_SECONDS: usize = 8;
const MIN_PER_SEC: usize = 150;
const MAX_PER_SEC: usize = 700;

#[derive(Default)]
pub(crate) struct State {
    wake: WakeCell,
    waited: Option<Waited>,
    /// Answered questions already folded, so one the reader opens again stays open.
    folded: FxHashSet<String>,
    /// The session whose whole transcript has been searched for them.
    searched: Option<String>,
    /// The newest thought seen arriving word by word, which needs no typing.
    streamed: Option<(String, usize)>,
    /// The newest thought typed out.
    done: Option<(String, usize)>,
    typing: Option<Typing>,
    /// The running turns' clocks, by the prompt or mode switch that opened each: they tick under rows that are
    /// not built again.
    clocks: FxHashMap<String, LiveText>,
}

struct Waited {
    session: String,
    secs: i64,
    clock: LiveText,
}

struct Typing {
    session: String,
    text: String,
    chars: usize,
    from: i64,
    took: i64,
    /// Characters shown, and the byte they end at.
    shown: usize,
    end: usize,
}

impl State {
    /// The words typed so far for `session`, and how long the thought took.
    pub(crate) fn typed(&self, session: &str) -> Option<(&str, i64)> {
        let t = self.typing.as_ref().filter(|t| t.session == session)?;
        Some((&t.text[..t.end], t.took))
    }

    /// While `session`'s model is waited on: what follows "Thinking" and the clock that keeps
    /// it current.
    pub(crate) fn waited(&self, session: &str) -> Option<(String, &LiveText)> {
        let w = self.waited.as_ref().filter(|w| w.session == session)?;
        Some((wait_words(w.secs), &w.clock))
    }
}

fn wait_words(secs: i64) -> String {
    if secs < WAIT_SECS { String::new() } else { format!("\u{00b7} {}", crate::turns::elapsed(secs * 1000)) }
}

/// The answered questions in `messages` that another call has followed.
fn followed_questions(messages: &[Message]) -> impl Iterator<Item = &str> {
    let mut called = false;
    messages
        .iter()
        .rev()
        .filter_map(|m| match m {
            Message::Assistant(a) => Some(a),
            _ => None,
        })
        .flat_map(|a| a.parts.iter().rev())
        .filter_map(move |part| {
            let Part::Tool(call) = part else { return None };
            let followed = std::mem::replace(&mut called, true);
            (followed && &*call.name == "question" && call.status == ToolStatus::Completed).then_some(&*call.id)
        })
}

/// Folds the answered questions the model has moved past: all of a chat when it is first shown,
/// then those among its newest messages.
fn fold_questions<S: TimelineHost>(s: &mut S, session: &str) -> bool {
    let state = &s.working_state().thought;
    let whole = state.searched.as_deref() != Some(session);
    let found = s.with_transcript(session, |t| {
        let from = if whole { 0 } else { t.messages.len().saturating_sub(4) };
        let ids: Vec<String> = followed_questions(&t.messages[from..])
            .filter(|id| !state.folded.contains(*id))
            .map(str::to_owned)
            .collect();
        (!t.messages.is_empty(), ids)
    });
    let Some((loaded, ids)) = found else { return false };
    if whole && loaded {
        s.working_state_mut().thought.searched = Some(session.to_owned());
    }
    let changed = !ids.is_empty();
    for id in ids {
        crate::disclosure::set_open(s, &format!("question-{id}"), false);
        s.working_state_mut().thought.folded.insert(id);
    }
    changed
}

/// Whether `model` thinks in silence: it sends a summary once done, never as it goes.
fn lumps(model: &ModelRef) -> bool {
    model.variant != "off" && (model.id.contains("sonnet-5-6") || model.id.contains("opus-5-6"))
}

/// When the model was last asked for its next step and has yet to show anything of it.
fn waiting_since(t: &Transcript) -> Option<i64> {
    match t.messages.iter().rev().find(|m| !matches!(m, Message::Notice(_)))? {
        Message::User { id, .. } => user_created(id),
        Message::Assistant(a) => match (a.completed.get(), a.parts.last()) {
            // The step's tools have run; the next request is out.
            (Some(done), Some(Part::Tool(_))) => Some(done),
            (None, None) => Some(a.created),
            (None, Some(Part::Reasoning { text, started, completed })) if completed.get().is_none() && text.is_blank() => {
                Some(*started)
            }
            (None, Some(Part::Tool(call))) if !matches!(call.status, ToolStatus::Pending | ToolStatus::Running) => Some(a.created),
            _ => None,
        },
        _ => None,
    }
}

/// What the model has done since a thought.
#[derive(Clone, Copy, PartialEq)]
enum Since {
    Nothing,
    /// Called a tool or thought again.
    Worked,
    /// Said something to the user, or the thought is no longer there to follow.
    Answered,
}

/// What followed the thought `key`: a message and which of its thoughts.
fn since_thought(t: &Transcript, key: &(String, usize)) -> Since {
    let Some(at) = t.messages.iter().rposition(|m| matches!(m, Message::Assistant(a) if a.id == key.0)) else {
        return Since::Answered;
    };
    // Its own message's parts up to and including the thought came before.
    let mut before = key.1 + 1;
    let mut since = Since::Nothing;
    for (i, message) in t.messages[at..].iter().enumerate() {
        let parts = match message {
            Message::Assistant(a) => &a.parts,
            Message::User { .. } => return Since::Answered,
            _ => continue,
        };
        for part in parts.iter() {
            if i == 0 && before > 0 {
                before -= usize::from(matches!(part, Part::Reasoning { .. }));
                continue;
            }
            match part {
                Part::Text { text } if !text.is_blank() => return Since::Answered,
                Part::Tool(_) => since = Since::Worked,
                Part::Reasoning { text, .. } if !text.is_blank() => since = Since::Worked,
                _ => {}
            }
        }
    }
    since
}

/// The newest thought of the newest reply that has one.
fn newest_thought(t: &Transcript) -> Option<((&str, usize), &Part)> {
    t.messages.iter().rev().take(4).find_map(|m| {
        let Message::Assistant(a) = m else { return None };
        let (count, part) = a.parts.iter().filter(|p| matches!(p, Part::Reasoning { .. })).enumerate().last()?;
        Some(((a.id.as_str(), count), part))
    })
}

/// Whether `message` switches the agent: planning and carrying out the plan are timed apart.
fn switches(message: &Message) -> bool {
    matches!(message, Message::Notice(n) if matches!(n.kind, NoticeKind::Agent { .. }))
}

/// The stretch of a turn holding message `at`, from its prompt or a mode switch up to the next
/// switch or the turn's end: the index and id of the message that opened it, when it started
/// and, once it is over, when its last step ended.
fn turn_span(t: &Transcript, at: usize, executing: bool) -> Option<(usize, &str, i64, Option<i64>)> {
    let (from, opener) = t.messages.iter().enumerate().take(at + 1).rev().find(|(_, m)| matches!(m, Message::User { .. }) || switches(m))?;
    let mut first = None;
    let mut last = None;
    let mut newest = true;
    for message in &t.messages[from + 1..] {
        match message {
            Message::Assistant(a) => {
                first = first.or(Some(a.created).filter(|&at| at > 0));
                last = a.completed.get().or(last);
            }
            Message::User { .. } => {
                newest = false;
                break;
            }
            // A switch before anything was done opens no stretch of its own.
            m if switches(m) && first.is_some() => {
                newest = false;
                break;
            }
            _ => {}
        }
    }
    let prompted = matches!(opener, Message::User { .. }).then(|| user_created(opener.id())).flatten();
    let started = prompted.or(first)?;
    let ended = if newest && executing { None } else { Some(last?) };
    Some((from, opener.id(), started, ended))
}

/// The turn's time beside the header of the group whose first step is part `part` of message
/// `entry`, when it is the first group of the turn or since its mode switch: counting while the turn runs, then its total.
pub(crate) fn turn_time<S: TimelineHost>(s: &S, p: &Pal, session: &str, entry: usize, part: usize) -> Option<El> {
    let now = s.now_ms_untracked();
    let executing = s.is_session_executing(session);
    let (words, clock) = s.with_transcript(session, |t| {
        let entry = entry.min(t.messages.len().checked_sub(1)?);
        let (from, id, started, ended) = turn_span(t, entry, executing)?;
        // A tool before this one, of a kind that groups, means an earlier group has the clock.
        let grouped = t.messages[from..=entry].iter().enumerate().any(|(i, message)| match message {
            Message::Assistant(a) => {
                let before = if from + i == entry { part } else { a.parts.len() };
                a.parts.iter().take(before).any(|part| matches!(part, Part::Tool(call) if {
                    let rule = crate::activity::rules::rule_bg(&call.name, false);
                    !rule.alone && !rule.hidden
                }))
            }
            _ => false,
        });
        if grouped {
            return None;
        }
        let words = crate::turns::elapsed((ended.unwrap_or(now) - started).max(0));
        let clock = ended.is_none().then(|| s.working_state().thought.clocks.get(id).cloned()).flatten();
        Some((words, clock))
    })??;
    let label = match clock {
        Some(clock) => text(words).live_text_reflow(&clock),
        None => text(words),
    };
    Some(label.key("turn-time").font(UI.features("\"tnum\"")).color(p.faint))
}

/// Counts the seconds the model is waited on, types out a thought that arrived whole, and wakes
/// for the next change.
pub fn poll<S: TimelineHost>(s: &mut S, tx: &mut Tx) -> bool {
    let now = s.now_ms_untracked();
    let session = s
        .active_session_id()
        .filter(|_| s.is_timeline_visible() && tx.window_visible())
        .map(str::to_owned);
    let detail = s.timeline_detail();
    // Nothing to type when popups are hidden, or the thought shows elsewhere: in its own open row,
    // or nowhere at all.
    let types = s.thought_popups() && !detail.expanded(Category::Thinking) && detail.placement(Category::Thinking) != Placement::Hidden;
    let executing = session.as_deref().is_some_and(|id| s.is_session_executing(id));
    let since = session.as_deref().filter(|id| executing && s.subagent_model_ref(id).is_some_and(lumps)).and_then(|id| {
        s.with_transcript(id, waiting_since).flatten()
    });
    // The newest thought: still arriving word by word, or finished a moment ago.
    let was = &s.working_state().thought;
    let mut streamed = None;
    let mut arrived = None;
    if let Some(id) = session.as_deref() {
        s.with_transcript(id, |t| {
            let Some((key, Part::Reasoning { text, started, completed })) = newest_thought(t) else { return };
            if text.is_blank() {
                return;
            }
            let key = (key.0.to_owned(), key.1);
            match completed.get() {
                None => streamed = Some(key),
                Some(done) if now - done < FRESH_MS && was.streamed.as_ref() != Some(&key) && was.done.as_ref() != Some(&key) => {
                    let text = text.prefix(text.len()).trim().to_owned();
                    let typing = Typing {
                        session: id.to_owned(),
                        chars: text.chars().count(),
                        text,
                        from: now,
                        took: (done - started).max(0) / 1000,
                        shown: 0,
                        end: 0,
                    };
                    // With the answer already here, or the run over, there is nothing to watch for.
                    let stale = !executing || since_thought(t, &key) == Since::Answered;
                    arrived = Some((key, (!stale).then_some(typing)));
                }
                Some(_) => {}
            }
        });
    }

    // The newest turn's clock: its id, how long it has run and whether it still does.
    let turn = session.as_deref().and_then(|id| {
        s.with_transcript(id, |t| {
            let (_, turn, started, ended) = turn_span(t, t.messages.len().checked_sub(1)?, executing)?;
            Some((turn.to_owned(), (ended.unwrap_or(now) - started).max(0), ended.is_none()))
        })
        .flatten()
    });

    // What has followed the thought on show.
    let followed = was.typing.as_ref().zip(was.done.as_ref()).map_or(Since::Nothing, |(typing, key)| {
        s.with_transcript(&typing.session, |t| since_thought(t, key)).unwrap_or(Since::Nothing)
    });

    let folded = session.as_deref().is_some_and(|id| fold_questions(s, id));
    let state = &mut s.working_state_mut().thought;
    let mut changed = folded;
    if streamed.is_some() {
        state.streamed = streamed;
    }
    if let Some((key, typing)) = arrived {
        state.done = Some(key);
        if types {
            changed |= typing.is_some() || state.typing.is_some();
            state.typing = typing;
        }
    }
    match session.as_ref().zip(since) {
        Some((id, since)) => {
            let secs = (now - since).max(0) / 1000;
            match &mut state.waited {
                Some(w) if w.session == *id => {
                    changed |= w.secs != secs;
                    w.secs = secs;
                    w.clock.set_instant(wait_words(secs));
                }
                waited => {
                    *waited = Some(Waited { session: id.clone(), secs, clock: LiveText::new(wait_words(secs)) });
                    changed = true;
                }
            }
        }
        None => changed |= state.waited.take().is_some(),
    }

    let mut next = since.map(|since| 1_000 - (now - since).rem_euclid(1_000));
    if let Some((turn, ran, running)) = turn {
        let words = crate::turns::elapsed(ran);
        if running {
            state.clocks.entry(turn).or_insert_with(|| LiveText::new("")).set_instant(words);
            let wait = 1_000 - ran % 1_000;
            next = Some(next.map_or(wait, |n| n.min(wait)));
        } else if let Some(clock) = state.clocks.get(&turn) {
            clock.set_instant(words);
        }
    }
    if let Some(typing) = state.typing.as_mut() {
        let rate = (typing.chars / TYPE_SECONDS).clamp(MIN_PER_SEC, MAX_PER_SEC);
        let typed_at = typing.from + (typing.chars * 1_000 / rate) as i64;
        // The answer, or the end of the run, takes its place at once; a next step leaves it up
        // long enough to read.
        let over = followed == Since::Answered
            || session.as_ref().is_some_and(|id| *id == typing.session) && !executing
            || followed == Since::Worked && now >= typed_at + LINGER_MS;
        // Another session's thought is dropped; a hidden window's waits.
        let left = session.as_ref().is_some_and(|id| *id != typing.session);
        if !types || left || over {
            state.typing = None;
            changed = true;
        } else if session.is_some() {
            let target = (((now - typing.from).max(0) as usize) * rate / 1_000).min(typing.chars);
            if target > typing.shown {
                // Whole words at a time, so that none jumps to the next line half typed.
                let rest = &typing.text[typing.end..];
                let cut = rest.char_indices().nth(target - typing.shown).map_or(rest.len(), |(at, _)| {
                    rest[at..].find(char::is_whitespace).map_or(rest.len(), |n| at + n)
                });
                typing.shown += rest[..cut].chars().count();
                typing.end += cut;
                changed = true;
            }
            // Fully typed and past its stay, only the transcript changing can end it.
            let wait = if typing.end < typing.text.len() { Some(STEP_MS) } else { Some(typed_at + LINGER_MS - now).filter(|&ms| ms > 0) };
            if let Some(wait) = wait {
                next = Some(next.map_or(wait, |n| n.min(wait)));
            }
        }
    }
    let event = match next {
        Some(wait) => WakeEvent::Arm { now: tx.clock(), wait: wait.max(1) as f64 / 1000.0 },
        None => WakeEvent::Disarm,
    };
    apply_wake(&s.working_state().thought.wake, event, tx);
    changed
}
