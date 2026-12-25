//! A secret an agent needs: a value for the machine its agents run on, or one a page asks for. It is typed here and
//! leaves only sealed; no answer, line or log ever holds it.

use link::calls::approvals::words::{SAVE_OFFLINE, Target, Tone, Tried, target};
use link::calls::approvals::{About, Act, Sink, State as Stands};
use link::seal::Secret;
use rune::{Cx, El, Key, Tx, col};

use super::frame::{Aside, Decide, Line, Paper, tint};
use super::{card_key, keep_focus};
use crate::State;
use crate::kit::Kind;
use crate::theme;

/// What stands where a stored value was typed.
pub const GIVEN: &str = "••••••••••••";

fn save(s: &mut State, tx: &mut Tx, request: &str, to: &str) {
    if s.cards.own(request).secret.text.is_empty() || !s.begin(request, Tried::Save) {
        return;
    }
    keep_focus(request, tx);
    let value = Secret::new(&s.cards.own(request).secret.text);
    s.act(Act::Give {
        request: request.into(),
        seal_to: to.into(),
        value,
    });
}

fn skip(s: &mut State, tx: &mut Tx, request: &str) {
    if s.begin(request, Tried::Skip) {
        keep_focus(request, tx);
        s.act(Act::End {
            request: request.into(),
        });
    }
}

pub fn card(p: &Paper, cx: &mut Cx<State>) -> El {
    let About::Secret {
        name,
        text: asks,
        sink,
        env,
        seal_to,
        field,
    } = &p.item.about
    else {
        return col();
    };
    let to = target(&p.s.cards.machines, sink, p.live);
    let (machine, key) = match &to {
        Target::Ready { machine, key } => (Some(*machine), Some(*key)),
        _ => (None, None),
    };
    // Sealed to the workspace's key when the request names it, so the vault keeps it and delivers it wherever its
    // agents run; else to the machine's.
    let seal_to = key.map(|key| seal_to.clone().unwrap_or_else(|| key.into()));
    let problem = match &to {
        Target::No(why) if p.open => Some(why.clone()),
        _ => p.problem.clone(),
    };
    if p.open
        && let Some(seen) = p.s.cards.seen.borrow_mut().get_mut(p.request)
    {
        seen.problem = problem.clone();
    }
    let can = p.free() && seal_to.is_some();

    let head = p.head(cx, |s| match (field, machine) {
        (Some(field), _) => {
            (s.own("needs your ").quote(&field.label))
                .own(" for ")
                .quote(&field.site);
        }
        (None, Some(machine)) => {
            s.own("needs a secret on ").name(machine);
        }
        (None, None) => {
            s.own("needs a secret");
        }
    });
    let mut about = match field {
        Some(field) => p.said(&field.why, false),
        None => p.said(asks, true),
    };
    about.extend(p.hidden(&machine.into_iter().collect::<Vec<_>>()));
    about.extend(p.hubs_note(None));
    about.extend(problem.map(|why| {
        p.note(Some(Tone::Warning), |s| {
            s.own(&why);
        })
    }));
    let sheet = p.sheet(
        None,
        field.as_ref().map(|f| p.address(&f.domain)),
        about,
        Some(typed(
            p,
            field.as_ref().map_or(name, |f| &f.label),
            sink,
            env.as_deref(),
            field.is_some(),
            seal_to.clone().filter(|_| can),
        )),
    );

    let decide = decide(
        p,
        cx,
        machine,
        seal_to.as_deref().filter(|_| can),
        field.is_some(),
    );
    let foot = p.foot(
        decide,
        machine.map(|_| Aside::Sealed("Never shown in the chat")),
        None,
    );
    let label = if field.is_some() {
        "Secure input"
    } else {
        "Secret for the lead"
    };
    let (request, open) = (p.request.to_string(), p.open);
    p.page(label, vec![head, sheet, foot], move |s, ev, tx| {
        let here = ev.key == Key::Enter && tx.focused() == Some(card_key(&request).as_str());
        let failed = (s.cards.own(&request).failed.as_ref()).map(|(tried, _)| *tried);
        if !open || !here || tx.key_repeat() {
            return false;
        }
        match (failed, &seal_to) {
            (Some(Tried::Skip), _) => skip(s, tx, &request),
            (Some(_), Some(to)) => save(s, tx, &request, to),
            _ => return false,
        }
        true
    })
}

/// The sheet's foot: where the value goes, and the one field for it. `to`: whom it is sealed to, once it can be given.
fn typed(
    p: &Paper,
    name: &str,
    sink: &Sink,
    env: Option<&str>,
    page: bool,
    to: Option<String>,
) -> El {
    let file = (!page).then(|| {
        let line = p.line(theme::sm(), |s| {
            s.quiet(|s| match sink {
                Sink::Order { .. } => {
                    s.own("For the agents of one order, until it closes");
                }
                Sink::Env { path, .. } | Sink::File { path, .. } => {
                    s.plain_mono(path);
                }
                _ => {
                    s.plain_mono(name);
                }
            });
        });
        line.pt(10.5).pb(1.5).px(16.0)
    });
    let ways = to.map(|to| (p.request.to_string(), to));
    let id = p.request.to_string();
    let place = match (p.open, &p.now.state) {
        (true, _) if page => "Type it here",
        (true, _) => "Paste it here",
        (false, Stands::Stored) => GIVEN,
        _ => "",
    };
    let line = Line {
        part: "secret",
        label: if page { name } else { "Secret value" },
        place,
        edit: &p.own.secret,
        sets: env.filter(|_| !page),
        high: if page { 44.0 } else { 38.0 },
    }
    .build(
        p,
        move |s| &mut s.cards.own(&id).secret,
        ways.map(|(id, to)| move |s: &mut State, tx: &mut Tx| save(s, tx, &id, &to)),
    );
    col().w_full().fill(tint(p.t)).children(file).child(line)
}

fn decide(
    p: &Paper,
    cx: &Cx<State>,
    machine: Option<&str>,
    to: Option<&str>,
    page: bool,
) -> Decide {
    if !p.open {
        return Decide::over(&p.went);
    }
    if !p.live {
        return Decide::only(None, SAVE_OFFLINE);
    }
    let failed = p.failure(machine.unwrap_or("the machine"));
    let empty = p.own.secret.text.is_empty();
    let again = (failed.as_ref()).is_some_and(|(tried, _, again)| *again && *tried != Tried::Skip);
    let (words, kind) = match (again && !empty, page) {
        (true, _) => ("Retry", Kind::Primary),
        (_, true) => ("Fill it in", Kind::Primary),
        (_, false) => ("Save secret", Kind::Primary),
    };
    let (id, seal) = (p.request.to_string(), to.unwrap_or_default().to_string());
    let mut answers = vec![p.button(cx, "save", words, kind, empty || to.is_none(), {
        move |s: &mut State, tx: &mut Tx| save(s, tx, &id, &seal)
    })];
    // A workspace from before it takes none but a sign-in's: no Skip then.
    if p.s.cards.features.iter().any(|f| f == "secret_skip") {
        let id = p.request.to_string();
        let words = match &failed {
            Some((Tried::Skip, ..)) => "Retry",
            _ => "Skip",
        };
        answers.push(p.button(cx, "skip", words, Kind::Quiet, !p.free(), {
            move |s: &mut State, tx: &mut Tx| skip(s, tx, &id)
        }));
    }
    let words = match (&p.own.acting, page) {
        (Some(Tried::Skip), _) => Some((None, "Skipping…".into())),
        (Some(_), true) => Some((None, "Filling it in…".into())),
        (Some(_), false) => Some((None, "Saving…".into())),
        (None, _) => failed.map(|(_, words, _)| (Some(Tone::Danger), words)),
    };
    Decide { answers, words }
}
