//! What a lead would bring from the person's 1Password: each item with a tick, and where they go. The items are read
//! and sealed on a machine of the person's: no value comes here, only their names.

use link::calls::approvals::words::{IMPORT_OFFLINE, Tone, Tried};
use link::calls::approvals::{About, Act, ImportItem};
use rune::{Cursor, Cx, El, ScrollSpec, Tx, col, row, text};

use super::frame::{Aside, Decide, Paper, Sign};
use super::keep_focus;
use super::say::Say;
use crate::State;
use crate::kit::{self, Kind};
use crate::theme::{self, QUICK};

/// Higher than this the items scroll.
const HIGH: f32 = 352.0;

fn import(s: &mut State, tx: &mut Tx, request: &str, items: Vec<(String, String)>) {
    if !items.is_empty() && s.begin(request, Tried::Import) {
        keep_focus(request, tx);
        s.act(Act::Import {
            request: request.into(),
            items,
        });
    }
}

fn dismiss(s: &mut State, tx: &mut Tx, request: &str) {
    if s.begin(request, Tried::DismissImport) {
        keep_focus(request, tx);
        s.act(Act::Dismiss {
            request: request.into(),
        });
    }
}

pub fn card(p: &Paper, cx: &mut Cx<State>) -> El {
    let About::Import {
        why,
        items,
        variables,
    } = &p.item.about
    else {
        return col();
    };
    let head = p.head(cx, |s| {
        s.own(if p.open { "wants" } else { "asked" })
            .own(" to bring ");
        match items.len() {
            1 => s.own("an item"),
            n => s.own(&format!("{n} items")),
        }
        .own(" from 1Password");
    });
    let mut about = if why.trim().is_empty() {
        Vec::new()
    } else {
        p.said(why, false)
    };
    about.extend(p.hidden(&[]));
    about.push(
        col()
            .key(p.key("items"))
            .role("group")
            .label("Items")
            .w_full()
            .mt(4.0)
            .max_h(HIGH)
            .scroll(ScrollSpec::default())
            .children((items.iter().enumerate()).map(|(i, item)| tick(p, i, item))),
    );
    let sign = if *variables {
        Sign::Variables
    } else {
        Sign::Vault
    };
    let sheet = p.sheet(Some(sign), None, about, None);
    let foot = p.foot(
        decide(p, cx, items),
        Some(Aside::Sealed("Never seen by the bot")),
        None,
    );
    p.page(
        "Import from 1Password",
        vec![head, sheet, foot],
        |_, _, _| false,
    )
}

/// One item: its tick, its name as the bot wrote it, and what it is.
fn tick(p: &Paper, i: usize, item: &ImportItem) -> El {
    let t = p.t;
    let on = !p.own.unticked.contains(&item.at);
    let off = !p.free();
    let (ink, quiet) = if off {
        (t.faint, t.faint)
    } else {
        (t.text, t.quiet)
    };
    let mut title = Say::new(t, theme::md(), ink, false);
    title.marks(&item.title, false);
    let mut site = Say::new(t, theme::md(), quiet, false);
    site.marks(item.site.as_deref().unwrap_or_default(), false);
    let site = (item.site.as_deref().is_some_and(|s| !s.is_empty()))
        .then(|| site.build().min_w(0.0).shrink());
    let more = row()
        .gap(8.0)
        .child(text(kind(&item.kind)).font(theme::md()).color(quiet))
        .children(site);
    let el = row()
        .items_start()
        .gap(8.0)
        // The space between two belongs to both, so a press never falls between them.
        .pt(if i == 0 { 0.0 } else { 8.0 })
        .key(p.key(&format!("item:{i}")))
        .role("checkbox")
        .focusable(true)
        .label(item.title.clone())
        .checked(on)
        .hover_motion(QUICK, QUICK)
        .child(kit::tick(t, on, off))
        .child(col().min_w(0.0).child(title.build()).child(more));
    if off {
        return el.disabled(true);
    }
    let (request, at) = (p.request.to_string(), item.at.clone());
    el.cursor(Cursor::Default)
        .on_press(move |s: &mut State, _: &mut Tx| {
            let unticked = &mut s.cards.own(&request).unticked;
            if !unticked.remove(&at) {
                unticked.insert(at.clone());
            }
        })
}

fn kind(kind: &str) -> &'static str {
    match kind {
        "login" => "Login",
        "token" => "Token",
        "card" => "Card",
        "address" => "Address",
        "env" => "Variable",
        _ => "Item",
    }
}

fn decide(p: &Paper, cx: &Cx<State>, items: &[ImportItem]) -> Decide {
    if !p.open {
        return Decide::over(&p.went);
    }
    if !p.live {
        return Decide::only(None, IMPORT_OFFLINE);
    }
    let ticked: Vec<_> = (items.iter())
        .filter(|i| !p.own.unticked.contains(&i.at))
        .map(|i| (i.at.clone(), i.title.clone()))
        .collect();
    let yes = if ticked.len() == items.len() {
        "Import".into()
    } else {
        format!("Import {}", ticked.len())
    };
    let off = !p.free();
    let none = ticked.is_empty();
    let id = p.request.to_string();
    let bring = move |s: &mut State, tx: &mut Tx| import(s, tx, &id, ticked.clone());
    let id = p.request.to_string();
    let answers = vec![
        p.button(cx, "import", yes, Kind::Primary, off || none, bring),
        p.button(
            cx,
            "dismiss",
            "Dismiss",
            Kind::Quiet,
            off,
            move |s: &mut State, tx: &mut Tx| dismiss(s, tx, &id),
        ),
    ];
    let words = match p.own.acting {
        Some(Tried::DismissImport) => Some((None, "Dismissing…".into())),
        Some(_) => Some((None, "Importing…".into())),
        None => (p.failure("the machine")).map(|(_, words, _)| (Some(Tone::Danger), words)),
    };
    Decide { answers, words }
}
