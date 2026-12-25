//! Signing a machine in to Claude or Google from here: it starts the sign-in and answers the page for it, the person
//! signs in there on this computer, and the code that page shows goes back once, sealed. Nothing of it is kept.

use link::calls::admin::Once;
use link::calls::machines::{Act, Ask, By, SignIn};
use link::model::Trouble;
use link::seal::Secret;
use rune::{Cx, El, TextEdit, Tx, col, row, text};

use super::look::Problem;
use super::{act, begin, busy, copy_button, failed};
use crate::State as App;
use crate::kit::{self, Kind};
use crate::screens::admin::line_input;
use crate::screens::settings::parts::{Row, Tone, live, notice, setting};
use crate::theme;

#[derive(Default)]
pub(super) struct Mine {
    claude: One,
    google: One,
}

#[derive(Default)]
struct One {
    step: Step,
    code: TextEdit,
}

#[derive(Default)]
enum Step {
    #[default]
    Idle,
    /// Where to sign in.
    Page(Once),
    /// What the machine says of it; Google's says on which plan.
    Done(String),
}

impl Mine {
    fn of(&mut self, by: By) -> &mut One {
        match by {
            By::Claude => &mut self.claude,
            By::Google => &mut self.google,
        }
    }
    fn one(&self, by: By) -> &One {
        match by {
            By::Claude => &self.claude,
            By::Google => &self.google,
        }
    }
}

fn signs(by: By) -> impl Fn(&Act) -> bool {
    move |a| matches!(a, Act::SignIn { by: it, .. } if *it == by)
}

pub(super) fn heard(s: &mut App, it: SignIn) {
    let mine = &mut s.screens.machines;
    if mine.on() != Some(&*it.machine) {
        return;
    }
    let one = mine.signs.of(it.by);
    one.step = match (it.done, it.url) {
        (Some(plan), _) if it.by == By::Google => Step::Done(plan),
        (Some(_), _) => Step::Done(it.message),
        (None, Some(url)) => Step::Page(url),
        (None, None) => Step::Idle,
    };
    // Its failed check goes with a new round of them.
    if it.by == By::Claude && matches!(one.step, Step::Done(_)) {
        act(s, Act::Check);
    }
}

/// A used or wrong code is spent, and the sign-in with it: it starts again.
pub(super) fn done(mine: &mut Mine, act: &Act, why: Option<&Trouble>) {
    if let (Act::SignIn { by, .. }, Some(_)) = (act, why) {
        *mine.of(*by) = One::default();
    }
}

fn ask(s: &mut App, by: By, ends: bool) {
    let mine = &mut s.screens.machines;
    let Some(machine) = mine.on().map(String::from) else {
        return;
    };
    let one = mine.signs.of(by);
    let code = ends.then(|| Secret::new(&one.code.text));
    if ends && one.code.text.trim().is_empty() {
        return;
    }
    one.code = TextEdit::default();
    if begin(mine, &Act::SignIn { machine: machine.clone(), by, ends }) {
        s.send(Ask::SignIn { machine, by, code }.into());
    }
}

/// Claude's failed sign-in on a machine, and the way to sign in from here.
pub(super) fn claude(s: &App, cx: &Cx<App>, name: &str, problem: &Problem) -> El {
    let words = Words {
        by: By::Claude,
        account: format!("the Claude account {name} should use"),
        open: "Log in…",
        send: "Log in",
        sending: "Logging in…",
        starts: format!("Starting the Claude sign-in on {name}…"),
    };
    let row = setting(cx, &problem.words);
    match &s.screens.machines.signs.claude.step {
        Step::Done(message) => row.says(Tone::Success, format!("Logged in on {name}. {message}")).into(),
        _ => steps(s, cx, row, words),
    }
}

/// Google's sign-in on a machine, for the agents on Antigravity there.
pub(super) fn google(s: &App, cx: &Cx<App>, name: &str) -> El {
    let whose = if name.ends_with('s') { "'" } else { "'s" };
    let words = Words {
        by: By::Google,
        account: format!("the Google account {name}{whose} agents on Antigravity should use"),
        open: "Sign in…",
        send: "Sign in",
        sending: "Signing in…",
        starts: format!("Starting Google's sign-in on {name}. The first one installs its program there, which can take a few minutes."),
    };
    let row = setting(cx, "Google Antigravity");
    match &s.screens.machines.signs.google.step {
        Step::Done(plan) => {
            let plan = if plan.is_empty() { "Google" } else { plan };
            row.says(Tone::Success, format!("Signed in · {plan}")).into()
        }
        _ => steps(s, cx, row, words),
    }
}

struct Words {
    by: By,
    account: String,
    open: &'static str,
    send: &'static str,
    sending: &'static str,
    starts: String,
}

fn steps(s: &App, cx: &Cx<App>, row: Row, words: Words) -> El {
    let by = words.by;
    if let Step::Page(url) = &s.screens.machines.signs.one(by).step {
        return row.below(form(s, cx, url, &words)).into();
    }
    let going = busy(s, signs(by));
    let not = failed(s, signs(by));
    let (label, again) = match (going, &not) {
        (true, _) => ("Starting…", false),
        (_, Some(_)) => ("Try again", true),
        _ => (words.open, false),
    };
    let key = if by == By::Claude { "sign.claude" } else { "sign.google" };
    let press = move |s: &mut App| ask(s, by, false);
    let button = kit::button(cx, key, label, Kind::Secondary, press).disabled(going || !live(s));
    let row = row.control(button.build());
    match not {
        Some(why) if again => {
            let late = s.screens.machines.failed.iter().any(|(a, t)| signs(by)(a) && t.code == "timeout");
            let why = if late && by == By::Google { "Google's sign-in link didn't come in time.".into() } else { why };
            row.below(notice(cx, Tone::Danger, why, None)).into()
        }
        _ if going => row.line(words.starts).into(),
        _ => row.into(),
    }
}

/// The page to sign in at, and the field for the code it shows.
fn form(s: &App, cx: &Cx<App>, url: &Once, words: &Words) -> El {
    let t = theme::of(cx);
    let by = words.by;
    let one = s.screens.machines.signs.one(by);
    let going = busy(s, signs(by));
    let say = |it: String| text(it).font(theme::sm()).color(t.quiet).wrap();
    let (key, copy, enter): (&'static str, _, _) = match by {
        By::Claude => ("sign.claude.code", "sign.claude.copy", "sign.claude.send"),
        By::Google => ("sign.google.code", "sign.google.copy", "sign.google.send"),
    };
    let to = url.0.clone();
    let open = move |_: &mut App, tx: &mut Tx| {
        let _ = tx.open_url(&to);
    };
    let open = kit::button(cx, format!("{key}.open"), "Open", Kind::Secondary, open).build();
    let page = text(&url.0).font(theme::xs().mono().lh(20.0)).color(t.text).truncate().grow(1.0).min_w(0.0).shrink();
    let page = row().w_full().items_center().gap(8.0).child(page).child(open);
    let page = page.child(copy_button(s, cx, copy.into(), "Copy", &url.0));
    let send = move |s: &mut App, _: &mut Tx| ask(s, by, true);
    let label = "The code the page shows";
    let field = line_input(cx, key, label, &one.code, move |s| &mut s.screens.machines.signs.of(by).code);
    let field = field.font(theme::xs().mono().lh(20.0)).placeholder("Code", t.faint).on_submit(send);
    let field = field.disabled(going).grow(1.0).min_w(0.0);
    let ready = live(s) && !going && !one.code.text.trim().is_empty();
    let verb = if going { words.sending } else { words.send };
    let send = kit::button(cx, enter, verb, Kind::Primary, send).disabled(!ready).build();
    col()
        .w_full()
        .gap(8.0)
        .child(say(format!("Open this page and sign in with {}.", words.account)))
        .child(page)
        .child(say(format!("{label}:")))
        .child(row().w_full().items_center().gap(8.0).child(field).child(send))
}
