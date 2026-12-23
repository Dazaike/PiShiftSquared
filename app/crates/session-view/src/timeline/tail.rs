//! A turn's tail, one row per turn for the session's life (keyed `tail-{turn}`). On the run's
//! turn (`RowContent::TurnTail`) it is the status line while the turn runs (Working, Thinking
//! where thoughts group, what the run waits on with Move to background beside it, a retry's
//! countdown), and it seals in place as the reply's footer, Copy and its meta, or Interrupted,
//! at the same height. On a finished turn (`RowContent::TurnFooter`) it is that turn's settled
//! footer under its words. A later prompt opens its own tail below it, so a tail never moves
//! across a prompt, a notice or a steer. All of it goes by the session's one
//! [`crate::run_state::SessionRunState`].

mod settled;

pub use settled::settled_tail;
pub(super) use settled::sealed_row;


use opencode_kit::model::{CompactionStatus, Message, Part, ToolPart, ToolStatus, Transcript};
use opencode_ui::virtual_key::{with_stack_key_parts, with_u64_key};
use rune::{El, RevealUnit, col, el, row, text};

use super::parts::{footer_top, last_reply_text, settled_hover};
use crate::TimelineHost;
use crate::palette::Pal;
use crate::run_state::{LiveActivity, TurnTailState};
use crate::style::{INSTANT, UI};
use crate::working::{Activity, COPY, Fades};

/// Aggregated assistant turn metrics passed to [`TimelineHost::message_footer`].
#[derive(Clone, Debug, PartialEq)]
pub struct MessageFooterInfo<'a> {
    pub session_id: &'a str,
    pub message_id: &'a str,
    pub model: Option<&'a str>,
    pub provider: Option<&'a str>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub cost: f64,
    pub steps: u32,
    pub completed: bool,
}

impl std::hash::Hash for MessageFooterInfo<'_> {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        (
            self.session_id,
            self.message_id,
            self.model,
            self.provider,
            [
                self.input_tokens,
                self.output_tokens,
                self.reasoning_tokens,
                self.cache_read_tokens,
                self.cache_write_tokens,
            ],
            self.cost.to_bits(),
            self.steps,
            self.completed,
        )
            .hash(state);
    }
}

/// Sums assistant step tokens, cost, model/provider, and step count for the turn containing `idx`.
/// Returns `None` unless `t.messages[idx]` is an assistant message, so a pending user prompt
/// without an assistant step yet never inherits the previous turn's metrics. Uses the first
/// assistant message id in the turn so `messageId` stays stable across steps.
pub(super) fn turn_footer_info<'a>(t: &'a Transcript, idx: usize, completed: bool) -> Option<MessageFooterInfo<'a>> {
    if !matches!(t.messages.get(idx), Some(Message::Assistant(_))) {
        return None;
    }
    let prompt = t.messages[..idx].iter().rposition(|m| matches!(m, Message::User { .. } | Message::Note { .. }));
    let from = prompt.map_or(0, |i| i + 1);
    let end = t.messages[idx..]
        .iter()
        .position(|m| matches!(m, Message::User { .. } | Message::Note { .. }))
        .map_or(t.messages.len(), |n| idx + n);
    let mut message_id = None;
    let mut model = None;
    let mut provider = None;
    let mut input_tokens = 0u64;
    let mut output_tokens = 0u64;
    let mut reasoning_tokens = 0u64;
    let mut cache_read_tokens = 0u64;
    let mut cache_write_tokens = 0u64;
    let mut cost = 0.0f64;
    let mut steps = 0u32;
    for msg in t.messages.get(from..end).into_iter().flatten() {
        if let Message::Assistant(a) = msg {
            if message_id.is_none() {
                message_id = Some(a.id.as_str());
            }
            steps = steps.saturating_add(1);
            cost += a.cost;
            if let Some(tok) = a.tokens() {
                input_tokens = input_tokens.saturating_add(tok.input);
                output_tokens = output_tokens.saturating_add(tok.output);
                reasoning_tokens = reasoning_tokens.saturating_add(tok.reasoning);
                cache_read_tokens = cache_read_tokens.saturating_add(tok.cache_read);
                cache_write_tokens = cache_write_tokens.saturating_add(tok.cache_write);
            }
            if let Some(m) = &a.model {
                if !m.id.is_empty() {
                    model = Some(m.id.as_str());
                }
                if !m.provider.is_empty() {
                    provider = Some(m.provider.as_str());
                }
            }
        }
    }
    Some(MessageFooterInfo {
        session_id: &t.session,
        message_id: message_id?,
        model,
        provider,
        input_tokens,
        output_tokens,
        reasoning_tokens,
        cache_read_tokens,
        cache_write_tokens,
        cost,
        steps,
        completed,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum TailFold { Actions, Landing }

fn wrap_tail(lane: El, turn_media: Option<El>, extra: Vec<El>) -> El {
    col().w_full().children(turn_media).child(lane.key("lane"))
        .children((!extra.is_empty()).then(|| col().key("plugin-message-footer").w_full().mt(4.0).gap(4.0).children(extra)))
}

fn render_turn_media<S: TimelineHost>(s: &S, p: &Pal, t: &Transcript, reply: usize) -> Option<El> {
    if !s.transcript_media() {
        return None;
    }
    let cfg = crate::media::Config::read(true, s.knobs());
    if !cfg.turn {
        return None;
    }
    let range = crate::media::turn::turn_range(t, reply);
    let last_text = last_reply_text(&t.messages[reply]).filter(|p| p.may_have_inline_media() || s.reply_index(&t.session).is_some()).map_or(std::borrow::Cow::Borrowed(""), opencode_kit::model::ProseText::as_cow);
    let tid = crate::media::turn::turn_id(t, reply);
    let media = crate::media::turn::gallery_for_turn(tid, &t.messages[range], &last_text, &cfg, s.timeline_detail(), s.reply_index(&t.session))?;
    crate::media::gallery::turn_gallery(s, p, &t.session, &media, &cfg, crate::style::content_w().max(0.0))
}

/// Whether the active turn currently shows a running compaction row (`liveCompaction`,
/// `packages/app/src/session/timeline/message-timeline.tsx`, `opencode#68921`), which renders
/// its own Compacting indicator so `Working` steps aside.
pub(super) fn live_compaction(t: &Transcript, revert: Option<&str>) -> bool {
    let visible = &t.messages[..t.visible_len(revert)];
    for msg in visible.iter().rev() {
        match msg {
            Message::Compaction(c) if c.status == CompactionStatus::Running => return true,
            Message::User { .. } | Message::Note { .. } => return false,
            _ => {}
        }
    }
    false
}

/// Resolves `TurnTailState` across server state, Adaptive Drip drain, and `Handoff::Settling`
/// without letting `settling && !raw_busy` pull an already-aborted or stopped turn back into `Live`.
pub(super) fn tail_state<S: TimelineHost>(
    s: &S,
    session: &str,
    run: crate::run_state::SessionRunState,
    raw_busy: bool,
    settling: bool,
    anchor_msg: &Message,
) -> TurnTailState {
    match TurnTailState::of(run, raw_busy || settling, anchor_msg) {
        TurnTailState::Live(_) if settling && !raw_busy => {
            TurnTailState::Live(s.working_state().settling_activity(session).unwrap_or(LiveActivity::Working))
        }
        state => state,
    }
}

/// Shared by the memo stamp and both builders. A stopped producer has no
/// activity even while its last part still owns the reveal and growth tracks.
#[derive(Hash)]
pub(super) struct Lane {
    pub state: TurnTailState,
    pub working: bool,
    pub thought_row: bool,
    pub copy: bool,
    pub mask: Option<[bool; 3]>,
    pub words: &'static str,
    pub heading: Option<String>,
    pub retry: Option<(String, String)>,
    /// The model is waited on in silence: its seconds tick beside "Thinking".
    pub timed: bool,
    /// A thought typing itself out: its words so far and the seconds it took.
    pub typed: Option<(String, i64)>,
    /// The commands of the chain the shell is working through.
    pub steps: Vec<Step>,
}

/// One command of a running chain, as the bridge reads omp's shell trace.
#[derive(Hash)]
pub(super) struct Step {
    command: String,
    state: StepState,
    ms: Option<u64>,
}

#[derive(Hash, Clone, Copy, PartialEq)]
enum StepState {
    Pending,
    Running,
    Done,
    Failed,
}

/// Commands listed at once; a longer chain scrolls with the one running.
const STEPS_SHOWN: usize = 10;

fn running_steps(t: &Transcript, revert: Option<&str>) -> Vec<Step> {
    let Some(call) = running_shell(t, revert) else { return Vec::new() };
    let metadata = call.payload.metadata();
    let Some(steps) = metadata["steps"].as_array() else { return Vec::new() };
    steps
        .iter()
        .filter_map(|step| {
            Some(Step {
                command: step["text"].as_str()?.to_owned(),
                state: match step["state"].as_str()? {
                    "running" => StepState::Running,
                    "done" => StepState::Done,
                    "failed" => StepState::Failed,
                    _ => StepState::Pending,
                },
                ms: step["ms"].as_u64(),
            })
        })
        .collect()
}

/// The chain under the status line, the command running now marked, as omp's terminal shows it.
fn steps_block(p: &Pal, steps: &[Step]) -> El {
    let running = steps.iter().position(|step| step.state == StepState::Running).unwrap_or(0);
    let end = (running.saturating_sub(4) + STEPS_SHOWN).min(steps.len());
    let start = end.saturating_sub(STEPS_SHOWN);
    let note = |key: &'static str, words: String| text(words).key(key).font(UI).color(p.faint);
    let rows = steps[start..end].iter().enumerate().map(|(i, step)| {
        let (mark, ink) = match step.state {
            StepState::Running => ("\u{25b8}", p.accent),
            StepState::Done => ("\u{2713}", p.faint),
            StepState::Failed => ("\u{2715}", p.danger),
            StepState::Pending => ("\u{00b7}", p.faint),
        };
        let command = crate::tools::shell_code::ink(p, &crate::tools::plain::one_line(&step.command), p.muted)
            .opacity(if step.state == StepState::Running { 1.0 } else { crate::tools::shell_code::PREVIEW_OPACITY })
            .truncate_fade()
            .shrink()
            .min_w(0.0);
        let took = step.ms.map(|ms| {
            let words = if ms < 1000 { format!("{ms}ms") } else { format!("{:.1}s", ms as f64 / 1000.0) };
            text(words).key("took").font(UI.features("\"tnum\"")).color(p.faint)
        });
        with_u64_key("step-", (start + i) as u64, |k| row().key(k))
            .w_full()
            .gap(8.0)
            .center_y()
            .child(text(mark).key("mark").font(UI).color(ink).w(12.0))
            .child(command)
            .children(took)
    });
    col().key("shell-steps").w_full().gap(2.0).px(12.0).py(8.0).radius(8.0).border(1.0, p.border_muted).fill(p.layer1)
        .children((start > 0).then(|| note("earlier", format!("\u{2026} {start} earlier"))))
        .children(rows)
        .children((end < steps.len()).then(|| note("later", format!("\u{2026} {} more", steps.len() - end))))
}

/// Seconds each typed letter takes to fade in.
const TYPE_FADE: f32 = 0.35;

/// A thought under the status line, unboxed: its words fade in as they are typed.
/// A thought typing itself out. `took` heads it with "Thought 5s", unless the status line above
/// already says Thinking: one label at a time.
fn thought_block(p: &Pal, words: String, took: Option<i64>) -> El {
    let label = took.map(|took| {
        text(format!("{} {}", opencode_i18n::t!("ui.message.thought"), crate::turns::elapsed(took.max(1) * 1000))).key("label").font(UI).color(p.faint)
    });
    col().key("typed-thought").w_full().gap(4.0)
        .children(label)
        .child(text(words).font(UI).color(p.muted).wrap().wrap_greedy().reveal(TYPE_FADE).reveal_unit(RevealUnit::Grapheme))
}

/// The shell call the turn's last step is running.
fn running_shell<'a>(t: &'a Transcript, revert: Option<&str>) -> Option<&'a ToolPart> {
    let (_, step) = crate::run_state::current_step(t, revert)?;
    step.parts.iter().rev().find_map(|part| match part {
        Part::Tool(call)
            if matches!(call.status, ToolStatus::Running | ToolStatus::Pending)
                && crate::activity::rules::current_name(&call.name) == "shell" =>
        {
            Some(&**call)
        }
        _ => None,
    })
}

/// The name, as its row shows it, of that command.
fn running_command<'a>(t: &'a Transcript, revert: Option<&str>) -> Option<std::borrow::Cow<'a, str>> {
    let summary = running_shell(t, revert)?.payload.summary();
    Some(crate::tools::naming::shell_name(summary.input.description(), summary.command().unwrap_or("")))
}

/// Whether the model is only holding for its subagents: nothing of its own runs, so the chat shows
/// no status line and the composer no Stop.
pub fn waits_on_subagents(t: &Transcript) -> bool {
    waiting_call(t).is_some_and(|call| {
        let summary = call.payload.summary();
        // The bridge marks a wait that holds for nothing but subagents.
        matches!(summary.input.description(), Some("subagent" | "subagents"))
    })
}

fn waiting_call(t: &Transcript) -> Option<&ToolPart> {
    let reply = t.messages.iter().rev().find_map(|m| match m {
        Message::Assistant(a) => Some(a),
        _ => None,
    })?;
    // The wait need not be the step's last call: omp can make others beside it.
    reply.parts.iter().rev().find_map(|part| match part {
        Part::Tool(call) if &*call.name == "wait" && matches!(call.status, ToolStatus::Pending | ToolStatus::Running) => Some(&**call),
        _ => None,
    })
}

/// Whether `turns::fold_turn` projects a trailing live `Block::Thought` under `Placement::Separate`:
/// either a nonblank trailing reasoning part, or a blank/uncompleted one that is literally the final
/// part of the active uncompleted, unhalted assistant step (a blank reasoning followed by an empty
/// text part or hidden/stopped-empty tool is skipped by `turns::fold_turn`).
fn separate_thought_row(messages: &[Message], detail: &crate::detail::Detail, executing: bool) -> bool {
    use opencode_kit::model::NoticeKind;
    if crate::working::walk_trailing_thoughts(messages, detail, executing, |_, _, body, _| body.is_blank()) {
        return true;
    }
    for m in messages.iter().rev() {
        match m {
            Message::Assistant(a) => {
                return !crate::turns::step_halted(a)
                    && a.completed.is_none()
                    && matches!(
                        a.parts.last(),
                        Some(Part::Reasoning { text, completed, .. }) if completed.is_none() || text.is_blank()
                    );
            }
            Message::Notice(n)
                if !matches!(n.kind, NoticeKind::Idle(_))
                    && (crate::detail::notice_placement(n, detail) == crate::detail::Placement::Hidden
                        || super::echoes_user_shell(n, messages)) => {}
            _ => return false,
        }
    }
    false
}

/// Whether a projected trailing live `Block::Thought` owns the status slot for `t`. A grouped
/// thought can acquire ink before the label dwell expires; the poll timer and the lane must agree
/// on the first frame the row actually exists.
pub(crate) fn thought_row<S: TimelineHost>(s: &S, t: &Transcript, busy: bool, activity: Option<LiveActivity>) -> bool {
    let session = t.session.as_str();
    if !busy || s.working_label_for(session).is_some() || s.session_revert(session).is_some() {
        return false;
    }
    let settings = s.timeline_detail();
    match settings.placement(crate::detail::Category::Thinking) {
        crate::detail::Placement::Separate => {
            activity == Some(LiveActivity::Thinking)
                && separate_thought_row(&t.messages, &settings, s.is_session_executing(session))
        }
        crate::detail::Placement::Grouped
            if !matches!(activity, Some(LiveActivity::Retrying | LiveActivity::WaitingUser(_))) =>
        {
            crate::working::walk_trailing_thoughts(&t.messages, &settings, s.is_session_executing(session), |_, _, body, _| body.is_blank())
        }
        _ => false,
    }
}

pub(super) fn lane_state<S: TimelineHost>(
    s: &S, t: &Transcript, tk: &str, reply: Option<usize>, anchor: usize, detail: &super::TurnTailDetail,
) -> Lane {
    let session = t.session.as_str();
    let run = s.run_state(session);
    let draining = reply.is_some_and(|i| s.line_hold().is_draining(session, t.messages[i].id()));
    let settling = s.working_state().is_settling(session, &detail.run);
    let state = tail_state(s, session, run, detail.busy || draining, settling, &t.messages[anchor]);
    let interrupted = state == TurnTailState::Interrupted;
    let copy = reply.is_some() && state.status().is_none() && !draining && !settling
        && run != crate::run_state::SessionRunState::Stopping;
    let thought_row = thought_row(s, t, detail.busy, state.status());
    let compacting = state.status() == Some(LiveActivity::Working) && live_compaction(t, s.session_revert(session));
    let working = state.status().is_some() && !thought_row && !compacting && !waits_on_subagents(t);
    let heading = match state.status() {
        Some(activity @ (LiveActivity::Thinking | LiveActivity::WaitingBackground)) if working => {
            s.working_state().steady.borrow().heading(session, activity).map(str::to_owned)
        }
        _ => None,
    };
    // With no heading to show, the seconds say a silently thinking model is still at it.
    let waited = matches!(state.status(), Some(LiveActivity::Working | LiveActivity::Thinking))
        && s.working_state().thought.waited(session).is_some();
    let retry = (state.status() == Some(LiveActivity::Retrying))
        .then(|| crate::run_state::open_retry(t, s.session_revert(session)).map(|r| crate::turn_errors::retry_copy_for(s, r)))
        .flatten();
    let mut words = crate::working::status(s, run);
    // The command waited on goes by its row's name, not "shell".
    if state.status() == Some(LiveActivity::WaitingShell)
        && let Some(named) = running_command(t, s.session_revert(session))
            .and_then(|name| crate::tools::naming::waiting_words(&name))
    {
        words = named;
    }
    let mask = (s.active_session_id() == Some(session)).then(|| {
        let w = s.working_state();
        let f = &w.fades;
        let now = w.poll_clock();
        let quiet = s.reduced_motion() || s.software_decorative_reduced();
        f.working.show_working(tk, working, now, quiet, thought_row && s.smooth_timeline());
        f.interrupted.show(tk, interrupted, now, quiet);
        f.footer.show(tk, copy, now, quiet);
        f.note_track_owner(session);
        f.visible_mask(tk)
    });
    let timed = waited && heading.is_none();
    if waited {
        words = opencode_i18n::t!("ui.sessionTurn.status.thinking");
    }
    let typed = s.working_state().thought.typed(session).map(|(words, took)| (words.to_owned(), took));
    let steps = running_steps(t, s.session_revert(session));
    Lane { state, working, thought_row, copy, mask, words, heading, retry, timed, typed, steps }
}

/// A nonblank trailing thought owns a measured Thought row, even when grouped.
pub(crate) fn grouped_live_thoughts<'a, S: TimelineHost>(
    s: &S, t: &'a Transcript, turn_running: bool, is_thinking: bool, detail: &crate::detail::Detail,
) -> Option<crate::working::LiveThoughts<'a>> {
    if !turn_running || !is_thinking
        || detail.placement(crate::detail::Category::Thinking) != crate::detail::Placement::Grouped
        || s.session_revert(&t.session).is_some()
    {
        return None;
    }
    crate::working::live_thoughts(&t.messages, detail, s.is_session_executing(&t.session))
}

/// Both the memo key and the row must agree on static opacity vs a Live binding.
pub(super) fn live_tracks<S: TimelineHost>(s: &S, session: &str, f: &Fades, on: bool, landing: bool) -> bool {
    !(s.reduced_motion() || s.software_decorative_reduced())
        && (on || landing || !f.resting() || s.working_state().has_session_state(session))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn turn_tail<S: TimelineHost>(
    s: &S, p: &Pal, t: &Transcript, row_key: &str, detail: &super::TurnTailDetail, reply: Option<usize>, anchor: usize,
) -> (El, TailFold) {
    let session = t.session.as_str();
    let run: &str = &detail.run;
    let state = with_stack_key_parts(&[session, "\0", run], |tk| lane_state(s, t, tk, reply, anchor, detail));
    let live = state.state.status().is_some();
    let interrupted = state.state == TurnTailState::Interrupted;
    let fades = state.mask.map(|_| &s.working_state().fades);
    let landing = fades.is_some_and(|f| row_key.strip_prefix("tail-").is_some_and(|turn| f.launched(turn)));
    let tail_fold = if !state.thought_row && landing && reply.is_none()
        && (detail.prompt_lead != super::rhythm::PromptLead::None || detail.tail >= super::rhythm::L - crate::working::LANE_TEXT_TOP - 0.5)
        && s.smooth_timeline() && !s.reduced_motion()
    {
        TailFold::Landing
    } else { TailFold::Actions };
    let drawn = state.mask.map_or(state.working, |m| m[0]);
    let delay = state.mask.is_some_and(|m| m[1] || m[2]);
    let says_thinking = state.working && state.words == opencode_i18n::t!("ui.sessionTurn.status.thinking");
    let mut activity = Activity::Label { words: state.words, heading: state.heading, retry: state.retry, timed: state.timed };
    let hint = fades.and_then(|f| {
        if state.working {
            *f.activity.borrow_mut() = std::mem::take(&mut activity);
        }
        let hint = status_hint(s, p, session, row_key, &f.activity.borrow());
        // Keep the anchor until the label and its hint have both left.
        if !state.working && !drawn && hint.is_none() {
            *f.activity.borrow_mut() = Activity::Empty;
        }
        hint
    });
    let hint_absent = hint.is_none();
    let frozen = fades.map(|f| f.activity.borrow());
    let status = status_row(s, p, session, row_key, frozen.as_deref().unwrap_or(&activity), state.working, drawn, delay, hint, landing, fades);
    let status = if reply.is_some() && !live { status.ride_bottom(f32::MAX) } else { status };
    let tracks = fades.filter(|f| live_tracks(s, session, f, live, landing));
    if let Some(f) = fades {
        let uses_live = landing || !f.resting() || tracks.is_some()
            || live_tracks(s, session, f, state.working || drawn, landing);
        f.set_live_bound(session, uses_live);
    }
    let (y, height) = geometry(t, reply, interrupted, detail.tail);
    // Collapse layout height as soon as a live thought row takes over so `TurnTail` shrinks on the
    // same frame the incoming `th-` row grows instead of holding `height` during the `Working` exit
    // fade; `drawn` still keeps `status_pair` mounted until the fade settles.
    let lane_h = if reply.is_none() && !interrupted && (!drawn || state.thought_row) && hint_absent { 0.0 } else { height };
    let copy_id = t.messages[reply.unwrap_or(anchor)].id();
    let footer = settled::footer(s, p, t, reply, interrupted, state.copy, true, tracks, state.mask, y);
    let lane = el().w_full().h(lane_h).frame_motion(INSTANT).opacity_motion(INSTANT)
        .hover_group_shared(settled_hover(copy_id)).hover_group_focus()
        .child(status).child(footer);
    let mut plugin_footer = if s.message_footer_version() != 0 {
        turn_footer_info(t, reply.unwrap_or(anchor), !live).map_or_else(Vec::new, |info| s.message_footer(p, &info))
    } else { Vec::new() };
    if state.steps.len() > 1 {
        plugin_footer.insert(0, steps_block(p, &state.steps));
    }
    // The newest turn's tail holds it: no prompt follows that turn.
    let newest = || !t.messages[reply.unwrap_or(anchor) + 1..].iter().any(|m| matches!(m, Message::User { .. }));
    if let Some((words, took)) = state.typed.filter(|_| newest()) {
        plugin_footer.insert(0, thought_block(p, words, (!says_thinking).then_some(took)));
    }
    let media = reply.filter(|_| state.copy && !interrupted).and_then(|i| render_turn_media(s, p, t, i));
    (wrap_tail(lane, media, plugin_footer), tail_fold)
}

/// A wordless interruption replaces the status on its centre line, including
/// the preceding row's inset. Keep the same footprint when history takes over.
pub(super) fn geometry(t: &Transcript, reply: Option<usize>, interrupted: bool, extra: f32) -> (f32, f32) {
    use crate::working::{H, LANE, ROW_TOP};
    let y = if reply.is_none() {
        extra + ROW_TOP + (H - COPY) / 2.0
    } else { footer_top(t, reply) };
    (y, (extra + LANE).max(lane_footer(y, reply.is_some(), interrupted)))
}

/// How tall the footer a run's lane holds stands: none with no reply or interruption, else Copy
/// under the reply's last words. Changed files under the
/// lane (`span`) read the same.
pub(super) fn lane_footer(copy_y: f32, has_text: bool, interrupted: bool) -> f32 {
    if !(has_text || interrupted) { 0.0 } else { copy_y + COPY }
}

pub(super) fn extra_stamp<S: TimelineHost>(s: &S, session: &str, row_key: &str) -> u64 {
    s.turn_tail_extra_version(session)
        .filter(|(turn, _)| row_key.strip_prefix("tail-") == Some(*turn))
        .map_or(0, |(_, stamp)| stamp)
}

fn status_hint<S: TimelineHost>(s: &S, p: &Pal, session: &str, row_key: &str, activity: &Activity) -> Option<El> {
    if matches!(activity, Activity::Label { retry: Some(_), .. }) { return None; }
    s.turn_tail_extra(p, session, row_key.strip_prefix("tail-")?)
}

/// A retry's countdown beside the status line (`session-retry.tsx`): "Attempt 2 · retrying in
/// 5s · what failed", faint, cut to the lane's width, the whole message in a tooltip above it.
/// The countdown moves in place (`turn_errors::poll` wakes for each second).
fn retry_note(p: &Pal, message: &str, info: &str) -> El {
    let line = crate::tools::plain::one_line_owned(message.to_owned());
    row().key("retry").h(crate::working::H).gap(4.0).center_y().shrink().min_w(0.0).role("status")
        .hit().cursor(rune::Cursor::Help).help(message.to_owned()).help_above()
        .child(text(info.to_owned()).key("info").font(UI.features("\"tnum\"")).color(p.faint))
        .child(text("\u{00b7}").key("sep").font(UI).color(p.faint))
        .child(text(line).key("what").font(UI).color(p.faint).shrink().min_w(0.0).truncate_fade())
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn status_row_inner(
    p: &Pal, session: &str, turn_key: &str, activity: &Activity, working: bool,
    delay_in: bool, hint: Option<El>, fades: Option<&Fades>, launch: Option<&Fades>,
    wipe: Option<&Fades>, pair: Option<(El, El)>, tracks: bool, quiet: bool,
) -> El {
    use crate::working::{H, LANE, ROW_TOP};
    let (words, heading, retry) = match activity {
        Activity::Label { words, heading, retry, .. } => (*words, heading.as_deref(), retry.as_ref()),
        Activity::Empty => ("", None, None),
    };
    // Sealed and live tails can share a run. Their drums must never share a reel.
    let mut status_pair = row().key("status-pair").h(H).center_y().gap(0.0);
    if let Some((word_el, heading_el)) = pair {
        if heading.is_some_and(|h| !h.is_empty()) || retry.is_some() { status_pair = status_pair.shrink().min_w(0.0); }
        if !quiet { status_pair = status_pair.animate_layout().animated_changes().motion(opencode_ui::roll::SLIDE); }
        status_pair = status_pair.child(word_el);
        let mut extra = row().key("status-extra").h(H).center_y().shrink().min_w(0.0)
            .transition(rune::Transition::none()).instant_entrances().child(heading_el);
        if let Some((message, info)) = retry {
            extra = extra.child(retry_note(p, message, info).ml(8.0));
        }
        if let Some(f) = wipe { extra = extra.live_opacity(f.binding_pending()); }
        status_pair = status_pair.child(extra);
    } else {
        // Keep the zero-opacity binding mounted so Working can fade back
        // after a thought or footer. Only the hidden reels are finished.
        with_stack_key_parts(&["status/", session, "\0", turn_key], opencode_ui::drum::forget);
        with_stack_key_parts(&["heading/", session, "\0", turn_key], opencode_ui::drum::forget);
        status_pair = status_pair.instant_changes();
    }
    if !working { status_pair = status_pair.inert().a11y_hidden(); }
    // The tail is already keyed by prompt. Matching across turns would carry
    // the old status over a delivered steer while its own footer fades.
    let status_pair = match fades {
        Some(f) if tracks => status_pair.live_opacity(f.working.binding_working(delay_in)),
        _ => status_pair.opacity(if working { 1.0 } else { 0.0 }).opacity_motion(INSTANT),
    };
    let hint = hint.map(|hint| {
        let slot = row().key("hint-gate").center_y().transition(rune::Transition::none()).child(hint);
        if let Some(f) = wipe { slot.live_opacity(f.binding_pending()) } else { slot }
    });
    let gap = if !words.is_empty() && hint.is_some() { 8.0 } else { 0.0 };
    let status = row().key("status").w_full().h(H).center_y().gap(gap);
    let mut status = if quiet {
        status.transition(rune::Transition::none())
    } else {
        status
            .animate_layout()
            .animated_changes()
            .motion(opencode_ui::roll::SLIDE)
            .transition(
                rune::Transition::asymmetric(rune::Transition::identity(), rune::Transition::opacity())
                    .springs(rune::SpringPair::new(rune::Spring::NONE, rune::Spring::new(0.09, 0.0))),
            )
            .transition_opacity_motion(INSTANT, rune::Curve::tween(crate::working::STATUS_EXIT, rune::Easing::EXIT))
    }
    .child(status_pair)
    .children(hint)
    .pin(Some(0.0), None, Some(0.0), Some(LANE - ROW_TOP - H));
    status = status.ride_bottom(ROW_TOP);
    // The turn a launched prompt opens shows its lane once that prompt's bubble lands.
    if let Some(f) = launch.filter(|_| wipe.is_none()) {
        status = status.live_opacity(f.binding_pending());
    }
    status
}

/// The lane's row, as official's `StatusLane` lays it out (`timeline-status-lane`: flex, centred,
/// 8 apart): Working's `words`, then what the host puts beside them (the background hint),
/// centred on the 16 pt line at `LANE_TEXT_TOP`. A fading hint keeps the words' width on
/// its own turn. A retry's countdown stands where the hint would. The lane of
/// the turn a launched prompt opens (`landing`) waits, unseen, until that prompt's bubble lands.
#[allow(clippy::too_many_arguments)]
fn status_row<S: TimelineHost>(
    s: &S, p: &Pal, session: &str, turn_key: &str, activity: &Activity, working: bool, drawn: bool,
    delay_in: bool, hint: Option<El>, landing: bool, fades: Option<&Fades>,
) -> El {
    let quiet = s.reduced_motion() || s.software_decorative_reduced();
    let launch = fades.filter(|_| landing && !quiet);
    let wipe = launch.filter(|_| s.smooth_timeline() && opencode_i18n::direction() != opencode_i18n::Direction::Rtl);
    let pair = (working || drawn || hint.is_some()).then(|| {
        let (words, heading_text) = match activity {
            Activity::Label { words, heading, .. } => (*words, heading.as_deref().unwrap_or_default()),
            Activity::Empty => ("", ""),
        };
        with_stack_key_parts(&[session, "\0", turn_key], |drum| {
            let word = crate::working::row(s, p, session, working, words, fades.map(|_| drum)).key("working");
            // The pair owns the fade, including when its contents return.
            let word_el = crate::working::reveal(s, wipe, words, word)
                .transition(rune::Transition::none()).instant_entrances();
            let timed = matches!(activity, Activity::Label { timed: true, .. });
            let clock = timed.then(|| s.working_state().thought.waited(session)).flatten();
            let heading_el = match clock {
                // Not a drum: the clock changes under a row that is not built again.
                Some((words, clock)) => text(words).live_text_reflow(clock).font(UI.features("\"tnum\"")).color(p.muted).ml(6.0),
                None => crate::working::heading_row_edge(
                    s, p, drum, heading_text, 8.0, crate::working::HEADING_STAGGER, opencode_ui::roll::EDGE_X,
                ),
            }
            .key("thought-heading");
            (word_el, heading_el)
        })
    });
    let tracks = fades.is_some_and(|f| live_tracks(s, session, f, working || drawn, landing));
    status_row_inner(p, session, turn_key, activity, working, delay_in, hint, fades, launch, wipe, pair, tracks, quiet)
}
