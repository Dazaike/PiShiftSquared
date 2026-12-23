//! The model switcher's curated list (`/api/picker/models`): the user's own models, in their
//! order, with their own names and icons. The host reads and writes it; [`crate::switcher`]
//! shows and edits it.

use opencode_kit::model::ModelRef;
use rustc_hash::FxHashMap;
use serde_json::{Value, json};

#[derive(Clone, Debug)]
pub struct Entry {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub icon_url: Option<String>,
    pub hidden: bool,
    /// The catalog key (`provider:id`) the entry selects; `None` when the server offers no such
    /// model, and until the server has answered for a new or re-pointed one.
    pub key: Option<String>,
    /// The server's path to the icon's bytes.
    pub icon: Option<String>,
}

/// The list as one server keeps it.
#[derive(Default)]
pub struct Curated {
    pub entries: Vec<Entry>,
    /// Decoded icons by [`Entry::icon`]; `None` while loading or when it failed.
    pub icons: FxHashMap<String, Option<rune::Image>>,
    /// Whether the server has been asked for the list.
    pub requested: bool,
    /// Whether the server's list has arrived; until then an edit would overwrite it unseen.
    pub loaded: bool,
    /// Counts local edits, so a reply older than one is dropped.
    pub rev: u64,
    /// Why the last read or save didn't stick.
    pub error: Option<&'static str>,
}

impl Curated {
    /// Replaces the list with a reply's `data`; a reply without one changes nothing.
    pub fn load(&mut self, data: &Value) {
        let Some(list) = data.as_array() else { return };
        self.loaded = true;
        self.entries = list
            .iter()
            .filter_map(|e| {
                let text = |key: &str| e[key].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
                let id = text("id")?;
                let model = &e["model"];
                Some(Entry {
                    name: text("name").unwrap_or_else(|| id.clone()),
                    provider: text("provider").unwrap_or_else(|| "generic".into()),
                    icon_url: text("iconUrl"),
                    hidden: e["hidden"].as_bool().unwrap_or(false),
                    key: model["providerID"]
                        .as_str()
                        .zip(model["id"].as_str())
                        .map(|(provider, id)| format!("{provider}:{id}")),
                    icon: text("icon"),
                    id,
                })
            })
            .collect();
    }

    /// The body a save sends: the whole list in order.
    pub fn body(&self) -> Value {
        let models: Vec<Value> = self
            .entries
            .iter()
            .map(|e| {
                let mut v = json!({ "id": e.id, "name": e.name, "provider": e.provider });
                if let Some(url) = &e.icon_url {
                    v["iconUrl"] = url.as_str().into();
                }
                if e.hidden {
                    v["hidden"] = true.into();
                }
                v
            })
            .collect();
        json!({ "models": models })
    }

    /// The entry that selects `m`.
    pub fn entry_for(&self, m: &ModelRef) -> Option<&Entry> {
        self.entries.iter().find(|e| e.key.as_deref().is_some_and(|key| crate::model_key_eq(m, key)))
    }

    /// `entry`'s custom icon, once it has loaded.
    pub fn icon(&self, entry: &Entry) -> Option<&rune::Image> {
        self.icons.get(entry.icon.as_deref()?)?.as_ref().filter(|img| img.error().is_none())
    }

    /// The icons not asked for yet, marked as loading.
    pub fn take_wanted_icons(&mut self) -> Vec<String> {
        let mut wanted = Vec::new();
        for path in self.entries.iter().filter_map(|e| e.icon.as_ref()) {
            if !self.icons.contains_key(path) {
                self.icons.insert(path.clone(), None);
                wanted.push(path.clone());
            }
        }
        wanted
    }

    /// Whether an icon's bytes turned out not to decode, which the next view must hear about.
    pub fn has_broken_icons(&self) -> bool {
        self.icons.values().flatten().any(|img| img.error().is_some())
    }

    pub fn drop_broken_icons(&mut self) {
        for slot in self.icons.values_mut() {
            if slot.as_ref().is_some_and(|img| img.error().is_some()) {
                *slot = None;
            }
        }
    }

    /// Where `id` is in the list.
    pub fn index_of(&self, id: &str) -> Option<usize> {
        self.entries.iter().position(|e| e.id == id)
    }

    /// Adds an entry, or edits the one with id `original`. The id is required and unique.
    pub fn upsert(
        &mut self,
        original: Option<&str>,
        id: &str,
        name: &str,
        provider: &str,
        icon_url: &str,
    ) -> Result<(), &'static str> {
        let id = id.trim();
        if id.is_empty() {
            return Err("Model ID is required.");
        }
        let at = match original {
            Some(original) => Some(self.index_of(original).ok_or("This model has been removed.")?),
            None => None,
        };
        if self.entries.iter().enumerate().any(|(i, e)| Some(i) != at && e.id.eq_ignore_ascii_case(id)) {
            return Err("A model with this ID already exists.");
        }
        let name = name.trim();
        let provider = provider.trim();
        let icon_url = icon_url.trim();
        let mut entry = Entry {
            id: id.to_owned(),
            name: if name.is_empty() { id } else { name }.to_owned(),
            provider: if provider.is_empty() { "generic" } else { provider }.to_owned(),
            icon_url: (!icon_url.is_empty()).then(|| icon_url.to_owned()),
            hidden: false,
            key: None,
            icon: None,
        };
        match at {
            Some(at) => {
                let old = &mut self.entries[at];
                entry.hidden = old.hidden;
                // What the server resolved still holds while what it resolved from does.
                if old.id == entry.id && old.provider == entry.provider {
                    entry.key = old.key.take();
                }
                if old.icon_url == entry.icon_url {
                    entry.icon = old.icon.take();
                }
                *old = entry;
            }
            None => self.entries.push(entry),
        }
        Ok(())
    }

    pub fn remove(&mut self, id: &str) {
        self.entries.retain(|e| e.id != id);
    }

    pub fn toggle_hidden(&mut self, id: &str) {
        if let Some(e) = self.entries.iter_mut().find(|e| e.id == id) {
            e.hidden = !e.hidden;
        }
    }

    /// Moves `id` to index `to`.
    pub fn move_to(&mut self, id: &str, to: usize) {
        let Some(from) = self.index_of(id) else { return };
        let entry = self.entries.remove(from);
        self.entries.insert(to.min(self.entries.len()), entry);
    }
}
