//! The model switcher's curated list on the wire: `GET` and `PUT /api/picker/models`, and its
//! custom icons, fetched from the server with its credentials.

use opencode_kit::wire_error::WireError;
use rune::{Tracked, Tx};
use serde_json::Value;

use crate::App;
use crate::jobs::Apply;

const PATH: &str = "/api/picker/models";

impl App {
    /// Asks the server for the list.
    pub(crate) fn fetch_curated(&mut self) {
        if !self.live() {
            return;
        }
        let curated = &mut self.composer_ext.pickers.catalog.curated;
        curated.requested = true;
        curated.error = None;
        // Icons that failed are asked for again.
        curated.icons.retain(|_, img| img.is_some());
        let rev = curated.rev;
        self.job_async(move |srv| async move {
            let reply = srv.get(PATH).await;
            Box::new(move |s: &mut App, _: &mut Tx| s.land_curated(rev, reply)) as Apply
        });
    }

    /// Writes the edited list to the server.
    pub(crate) fn save_curated(&mut self) {
        if !self.live() {
            return;
        }
        let curated = &mut self.composer_ext.pickers.catalog.curated;
        curated.rev += 1;
        curated.error = None;
        let (rev, body) = (curated.rev, curated.body());
        self.job_async(move |srv| async move {
            let reply = srv.write("PUT", PATH, Some(body)).await;
            Box::new(move |s: &mut App, _: &mut Tx| {
                if reply.is_ok() {
                    s.land_curated(rev, reply);
                } else if s.composer_ext.pickers.catalog.curated.rev == rev {
                    // Show what the server still has, and why it isn't the edit.
                    s.fetch_curated();
                    s.composer_ext.pickers.catalog.curated.error = Some("Couldn't save the model list.");
                }
            }) as Apply
        });
    }

    /// A reply older than the last edit is dropped.
    fn land_curated(&mut self, rev: u64, reply: Result<Value, WireError>) {
        let Ok(reply) = reply else {
            let curated = &mut self.composer_ext.pickers.catalog.curated;
            if !curated.loaded {
                curated.error = Some("Couldn't load the model list.");
            }
            return;
        };
        if Tracked::untracked(&self.composer_ext.pickers.catalog).curated.rev != rev {
            return;
        }
        let curated = &mut self.composer_ext.pickers.catalog.curated;
        curated.load(&reply["data"]);
        for path in curated.take_wanted_icons() {
            self.fetch_curated_icon(path);
        }
    }

    fn fetch_curated_icon(&mut self, path: String) {
        self.job_async(move |srv| async move {
            let bytes = srv.get_bytes(&path).await;
            Box::new(move |s: &mut App, _: &mut Tx| {
                // Without bytes the provider's mark stays.
                let Ok(bytes) = bytes else { return };
                let image = Tracked::untracked(&s.composer_ext.attach.store).image_cache().load(bytes);
                s.composer_ext.pickers.catalog.curated.icons.insert(path, Some(image));
            }) as Apply
        });
    }

    /// Each tick: asks for a server's list the first time it is live, so the model button shows
    /// curated names before the switcher ever opens, and drops icons that would not decode.
    pub(crate) fn sync_curated(&mut self) -> bool {
        let curated = &Tracked::untracked(&self.composer_ext.pickers.catalog).curated;
        if !curated.requested {
            self.fetch_curated();
        } else if curated.has_broken_icons() {
            self.composer_ext.pickers.catalog.curated.drop_broken_icons();
            return true;
        }
        false
    }
}
