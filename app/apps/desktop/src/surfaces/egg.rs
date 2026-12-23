//! Desktop host adapter for `opencode-feature-egg` (`features/egg`).
//!
//! On `wasm32`, the 3D `wgpu` pin board, Brick Breaker game, and Web Audio synth are omitted to
//! keep `app_bg.wasm` lean; only the static new-session wordmark and a zero-sized `EGG` slot
//! remain so `view::draft` and `view::mod` work identically without `opencode-feature-egg`.

use opencode_kernel::Slot;

pub(crate) static EGG: Slot<Egg> = Slot::new();

/// PiShift's flat new-session wordmark, on every target.
mod mark {
    use opencode_ui::palette::Pal;
    use rune::{El, el, row};

    use crate::App;

    /// The flat new-session PiShift wordmark, where and as Desktop draws its own
    /// (`new-session/view.tsx:105-113`), without the interactive Easter egg.
    pub fn wordmark(_s: &App, p: &Pal, width: f32, _top: Option<f32>, _dark: bool) -> El {
        let width = if width > 0.0 { width } else { 1280.0 };
        let span = 0.8 * (width - 48.0).min(720.0);
        let k = (span * 0.75).round() / LOGO_W;
        let (stem, weak) = letter_colors(p);
        let (stem, weak) = (stem.alpha(stem.a * 0.16), weak.alpha(weak.a * 0.16));
        row().key("wordmark-row").w_full().justify_center().child(logo_at(k, stem, weak))
    }

    const LOGO_W: f32 = 713.0;
    const LOGO_H: f32 = 192.0;

    /// `pishift.svg` (713×192) cut into rectangles; the flag marks the weak fill in the
    /// lower part of the `p`'s hole and under the `h`'s arch.
    fn logo_at(k: f32, stem: rune::Color, weak: rune::Color) -> El {
        const RECTS: [(f32, f32, f32, f32, bool); 27] = [
            // p
            (0., 38., 105., 26., false), (0., 64., 26., 75., false), (79., 64., 26., 75., false), (0., 139., 105., 26., false), (0., 165., 26., 27., false), (26., 89., 53., 50., true),
            // i
            (136., 0., 26., 26., false), (136., 47., 26., 118., false),
            // s
            (194., 38., 101., 26., false), (194., 64., 26., 25., false), (194., 89., 101., 25., false), (269., 114., 26., 25., false), (194., 139., 101., 26., false),
            // h
            (322., 0., 26., 165., false), (348., 38., 78., 26., false), (400., 64., 26., 101., false), (348., 114., 52., 51., true),
            // i
            (453., 0., 26., 26., false), (453., 47., 26., 118., false),
            // f
            (530., 0., 62., 22., false), (530., 22., 26., 16., false), (511., 38., 81., 26., false), (530., 64., 26., 101., false),
            // t
            (640., 0., 26., 38., false), (620., 38., 93., 26., false), (640., 64., 26., 75., false), (640., 139., 73., 26., false),
        ];
        let mut logo = el().key("wordmark").size((LOGO_W * k).round(), (LOGO_H * k).round()).dir(rune::Direction::Ltr).instant_changes();
        for (x, y, w, h, counter) in RECTS {
            // Edges, not sizes, land on whole points, so neighbours neither gap nor overlap.
            let (x0, y0) = ((x * k).round(), (y * k).round());
            let (x1, y1) = (((x + w) * k).round(), ((y + h) * k).round());
            logo = logo.child(el().absolute(x0, y0).size(x1 - x0, y1 - y0).fill(if counter { weak } else { stem }));
        }
        logo
    }

    fn letter_colors(p: &Pal) -> (rune::Color, rune::Color) {
        let hex = |h: &str| rune::color::hex(h).unwrap_or(rune::Color::BLACK);
        match (p.theme, p.dark) {
            (0, true) => (hex("#7e7e7e"), hex("#343434")),
            (0, false) => (hex("#8f8f8f"), hex("#8f8f8f").alpha(0.3)),
            (_, _) => (p.standard.icon, p.standard.icon.alpha(0.3)),
        }
    }
}

pub use mark::wordmark as pishift_wordmark;

#[cfg(not(target_arch = "wasm32"))]
mod native {
    pub use opencode_feature_egg::*;

    use opencode_kernel::{CommandEntry, Feature, KernelBuilder};

    use super::EGG;
    use crate::{App, Route};

    impl opencode_feature_egg::EggHost for App {
        fn egg(&self) -> &Egg {
            // Untracked: egg frames step and draw without the view running; `egg::poll` says when
            // the view must rebuild.
            self.kernel.slots.untracked(&EGG)
        }

        fn egg_mut(&mut self) -> &mut Egg {
            self.kernel.slots.get_mut(&EGG)
        }

        fn is_draft_route(&self) -> bool {
            matches!(&*self.route, Route::Draft(_))
        }

        fn focus_composer(&mut self) {
            self.composer.focused = true;
        }
    }

    /// Kernel feature registration for the new-session Easter egg.
    pub struct EggFeature;

    impl Feature<App> for EggFeature {
        fn id(&self) -> &'static str {
            "feature.egg"
        }

        fn register(&self, builder: &mut KernelBuilder<App>) {
            builder.register_slot(&EGG);
            builder.add_command(
                CommandEntry::from_key(
                    "egg.play",
                    opencode_i18n::key!("rune.egg.play"),
                    crate::commands::order::EGG_PLAY,
                    |s, tx| run_play_command(s, tx),
                )
                .when(|s| can_play_command(s)),
            );
            builder.schedule(crate::tick::stage::INGEST_LOCAL, "egg.poll", |s, now, tx| {
                poll(s, now, tx)
            });
            builder.add_visibility("egg.visibility", |s, shown, tx| visibility(s, shown, tx));
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub use native::*;

#[cfg(target_arch = "wasm32")]
mod web {
    use opencode_kernel::{Feature, KernelBuilder};

    use super::EGG;
    use crate::App;

    #[derive(Default)]
    pub struct Egg;

    /// Kernel feature registration for the no-op browser wordmark slot.
    pub struct EggFeature;

    impl Feature<App> for EggFeature {
        fn id(&self) -> &'static str {
            "feature.egg"
        }

        fn register(&self, builder: &mut KernelBuilder<App>) {
            builder.register_slot(&EGG);
        }
    }

    pub mod view {
        pub use crate::surfaces::egg::pishift_wordmark as wordmark;
    }
}

#[cfg(target_arch = "wasm32")]
pub use web::*;
