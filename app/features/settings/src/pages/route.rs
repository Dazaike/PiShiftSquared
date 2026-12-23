//! Settings page routing metadata (`settings/route.ts`, `settings/pages.ts`): root tabs,
//! plugin pages, project sub-pages, rail labels, and icons.

use opencode_i18n::t;
use rune::Icon;
use rune_theme_opencode::icons as ic;

use super::project;

/// A page of Settings: Desktop's root tabs (`SettingsRootTab`), a plugin's page, or a project's tab.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub enum Page {
    Secrets,
    Extensions,
    Projects,
    /// Preferences (`general`).
    #[default]
    General,
    Appearance,
    Notifications,
    Shortcuts,
    /// PiShift's provider usage tracker, drawn by the host.
    Usage,
    Experimental,
    About,
    /// A plugin's own page (`SettingsPage` without a host page), by its contribution key.
    Plugin(String),
    /// A project's own pages (`SettingsProjectView`), by its folder.
    Project(String, project::Tab),
}

impl Page {
    /// The tab id Desktop's route names it by (`?tab=`), for settings search and plugins.
    pub fn id(&self) -> &str {
        match self {
            Page::Secrets => "secrets",
            Page::Extensions => "extensions",
            Page::Projects => "projects",
            Page::General => "general",
            Page::Appearance => "appearance",
            Page::Notifications => "notifications",
            Page::Shortcuts => "shortcuts",
            Page::Usage => "usage-tracker",
            Page::Experimental => "experimental",
            Page::About => "about",
            Page::Plugin(id) => id,
            Page::Project(_, tab) => tab.id(),
        }
    }

    /// The page tab `id` names; a plugin's page otherwise. `plugins` for the old Plugins page,
    /// which is Extensions' Plugins tab now.
    pub fn parse(id: &str) -> Page {
        match id {
            "secrets" => Page::Secrets,
            "extensions" | "plugins" => Page::Extensions,
            "projects" => Page::Projects,
            "general" | "preferences" | "" => Page::General,
            "appearance" => Page::Appearance,
            "notifications" => Page::Notifications,
            "shortcuts" | "keybinds" => Page::Shortcuts,
            "usage-tracker" | "usage" => Page::Usage,
            "experimental" => Page::Experimental,
            "about" => Page::About,
            // A project's page names no project; its list stands in.
            "project-general" | "project-extensions" => Page::Projects,
            other => Page::Plugin(other.to_owned()),
        }
    }

    /// Its name (`pageLabels`), as settings search places a result.
    pub fn label(&self) -> &'static str {
        match self {
            Page::Secrets => t!("settings.tab.secrets"),
            Page::Extensions => t!("settings.tab.extensions"),
            Page::Projects => t!("settings.tab.projects"),
            Page::General => t!("settings.tab.preferences"),
            Page::Appearance => t!("settings.general.section.appearance"),
            Page::Notifications => t!("settings.tab.notifications"),
            Page::Shortcuts => t!("settings.shortcuts.title"),
            Page::Usage => "Usage Tracker",
            Page::Experimental => t!("settings.tab.experimental"),
            Page::About => t!("settings.tab.about"),
            Page::Plugin(_) => "",
            Page::Project(_, tab) => tab.label(),
        }
    }

    /// Its name in the rail (`rootClientTabs`, `serverTabs`), which calls Shortcuts by its short name.
    pub fn tab_label(&self) -> &'static str {
        match self {
            Page::Shortcuts => t!("settings.tab.shortcuts"),
            other => other.label(),
        }
    }

    /// It shows one server's settings (`serverTabs` and a project's pages): Settings' own server
    /// ([`super::servers::Scope`]), with the switcher, or the unavailable page while it can't load.
    pub fn per_server(&self) -> bool {
        matches!(
            self,
            Page::Secrets | Page::Extensions | Page::Projects | Page::Project(..)
        )
    }

    /// Its rail icon (`pageIcons`).
    pub fn icon(&self) -> &'static Icon {
        match self {
            Page::Secrets => &ic::LOCK,
            Page::Extensions | Page::Plugin(_) => &ic::EXTENSIONS,
            Page::Projects => &ic::FOLDER,
            Page::General => &ic::SLIDERS,
            Page::Appearance => &ic::APPEARANCE,
            Page::Notifications => &ic::NOTIFICATIONS,
            Page::Shortcuts => &ic::KEYBOARD,
            Page::Usage => &ic::PROVIDERS,
            Page::Experimental => &ic::FLASK,
            Page::About => &ic::INFO,
            Page::Project(_, tab) => tab.icon(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ExtensionsTab {
    #[default]
    Mcps,
    Plugins,
    Skills,
}
