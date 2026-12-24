use ui::State;
use ui::kit::Toast;

use crate::fixture;

/// A scene's name begins with its part's: "newbot-…".
pub const ALL: &[crate::Scene] = &[("newbot-failed-hidden", |s| {
    over(s, |s| {
        s.toast = Some(
            Toast::new(
                "Couldn't add api to Storefront",
                "There's already a copy at ~/src/api.",
            )
            .bad()
            .action("Show", |_, _| {}),
        );
    })
})];

/// Over an open chat, as today's fixture has it.
fn over(s: &mut State, then: fn(&mut State)) {
    *s = fixture::load("typical", "storefront");
    then(s);
}
