//! Keep and Undo under each change of the Changed files card. The bridge does the undo and tells
//! the agent; here the card only notes what was said.

use std::hash::{Hash, Hasher};
use std::time::Duration;

use opencode_kit::wire_error::WireError;
use rune::{El, Tx, row, text};
use rune_kit::ButtonVariant;
use serde_json::{Value, json};
use session_view::turn_diff::Review;

use crate::App;
use crate::palette::Pal;

/// `None` until the card's diff holding this change is loaded.
pub(crate) fn actions(s: &App, p: &Pal, session: &str, file: &str, patch: &str) -> Option<El> {
    let review = rune::Tracked::untracked(&s.turn_diffs).review(session, file, patch)?;
    let row = row().w_full().justify_end().center_y().gap(8.0).px(12.0).py(6.0);
    if let Some(review) = review {
        let said = match review {
            Review::Kept => "Kept",
            Review::Undone => "Undone",
        };
        return Some(row.child(text(said).color(p.muted)));
    }
    let mut hash = rustc_hash::FxHasher::default();
    (session, file, patch).hash(&mut hash);
    let hash = hash.finish();
    // The bridge refuses an undo while the turn runs.
    let busy = rune::Tracked::untracked(&s.running).contains(session);
    let kit = opencode_ui::palette::kit(p);
    let button = |label: &'static str, variant, action: &'static str, disabled: bool| {
        let (session, file, patch) = (session.to_owned(), file.to_owned(), patch.to_owned());
        crate::widgets::button(label, variant)
            .disabled(disabled)
            .on_press(move |s: &mut App| post(s, action, session.clone(), file.clone(), patch.clone()))
            .build(&kit)
            .key(format!("change-{action}-{hash:016x}"))
    };
    Some(
        row.child(button("Keep", ButtonVariant::Ghost, "keep", false))
            .child(button("Undo", ButtonVariant::Neutral, "undo", busy)),
    )
}

fn post(s: &mut App, action: &'static str, session: String, file: String, patch: String) {
    let path = format!("/api/session/{}/changes", crate::switcher::encode(&session));
    let body = json!({ "action": action, "file": file, "patch": patch });
    let server = crate::servers::runtime::active(s).clone();
    crate::servers::runtime::with_server(s, &server, move |s| {
        s.job_async(move |srv| async move {
            let reply = srv.write_within("POST", &path, Some(body), Duration::from_secs(60)).await;
            Box::new(move |s: &mut App, _: &mut Tx| reviewed(s, &session, &file, &patch, reply)) as crate::jobs::Apply
        });
    });
}

fn reviewed(s: &mut App, session: &str, file: &str, patch: &str, reply: Result<Value, WireError>) {
    match reply {
        Ok(reply) => {
            let undone = reply["data"]["review"].as_str() == Some("undone");
            s.turn_diffs.set_review(session, file, patch, if undone { Review::Undone } else { Review::Kept });
            if !undone {
                return;
            }
            if reply["data"]["told"].as_bool() == Some(true) {
                crate::status_toast::succeed(s, "Change undone", "The agent hears of it with your next message");
            } else {
                crate::status_toast::succeed(s, "Change undone", "The agent was not told");
            }
        }
        Err(e) => crate::status_toast::failed_wire(s, "Undo failed", &e),
    }
}
