//! Settings, its pages one by one. A scene's name begins with its part's: "settings-…".

mod admin;

use link::calls::settings::{About, Heard};
use ui::State;
use ui::screens::settings::{self, Page};

use crate::fixture;

/// The sheet over the made-up workspace, its asker an admin there.
fn on(s: &mut State, page: Page) {
    *s = fixture::load("typical", "storefront");
    let about = About {
        version: "0.9.4+20261123.5877c50".into(),
        admin: true,
        without: Vec::new(),
    };
    settings::heard(s, Heard::About(about));
    settings::show(s, page);
}

pub const ALL: &[crate::Scene] = &[
    ("settings-general", |s| on(s, Page::General)),
    ("settings-bot", |s| on(s, Page::Bot)),
    ("settings-people", |s| admin::on(s, Page::People)),
    ("settings-signin", |s| admin::on(s, Page::SignIn)),
    ("settings-billing", |s| admin::on(s, Page::Billing)),
];
