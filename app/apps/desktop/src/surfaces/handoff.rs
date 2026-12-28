//! Handoff: the bridge writes a document of the chat and starts a new one from it, which opens
//! here when ready. The old chat is left as it is.

use std::time::Duration;

use opencode_kit::servers::ServerKey;
use opencode_kit::wire_error::WireError;
use rune::Tx;
use serde_json::{Value, json};

use crate::App;

pub(crate) fn start(s: &mut App, server: &ServerKey, id: &str, focus: Option<String>) {
    let path = format!("/api/session/{}/handoff", crate::switcher::encode(id));
    let body = focus.map_or_else(|| json!({}), |focus| json!({ "focus": focus }));
    crate::status_toast::say(s, "Writing handoff…", "The new chat opens when it's ready");
    let server = server.clone();
    crate::servers::runtime::with_server(s, &server.clone(), move |s| {
        s.job_async(move |srv| async move {
            // Longer than the bridge's own limit on writing the document.
            let reply = srv.write_within("POST", &path, Some(body), Duration::from_secs(660)).await;
            Box::new(move |s: &mut App, tx: &mut Tx| started(s, &server, reply, tx)) as crate::jobs::Apply
        });
    });
}

fn started(s: &mut App, server: &ServerKey, reply: Result<Value, WireError>, tx: &mut Tx) {
    let reply = match reply {
        Ok(reply) => reply,
        Err(e) => return crate::status_toast::failed_wire(s, "Handoff failed", &e),
    };
    match reply["data"]["sessionID"].as_str() {
        // Another server's window stays put; the chat waits in its list.
        Some(id) if crate::servers::runtime::same_peer_key(crate::servers::runtime::active(s), server) => s.open(id, tx),
        _ => crate::status_toast::succeed(s, "Handoff ready", "The new chat is in the sidebar"),
    }
}
