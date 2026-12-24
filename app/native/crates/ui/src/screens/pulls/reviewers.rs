//! Who reviews it, and the dialog that asks others for this one pull request: a fresh review follows.

use link::calls::pulls::{Act, Ask, Assigned, Model, Pull, Read, Row, Slot};
use link::model::Conn;
use rune::{Cx, El, Tx, col, row, text};

use super::words;
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{Dialog, Kind, Menu, button, dialog, icon_button, item, submenu};
use crate::theme::{self, Weight, radius};

const MOST: usize = 32;

/// The dialog, open.
pub struct Amend {
    pub pull: Pull,
    /// Who it was when it opened: a change after that is somebody else's.
    before: Assigned,
    after: Vec<Slot>,
    /// The page is being read again, so the reviewers aren't sure yet.
    pub reading: bool,
    pub failed: bool,
    going: bool,
}

fn offered(m: &Model) -> bool {
    !m.off && !m.fast && m.refused.is_none()
}

/// A model on an added endpoint: its own name there. The hub writes it "@endpoint/name".
fn endpoint(id: &str) -> Option<&str> {
    id.strip_prefix('@')?.split_once('/').map(|p| p.1)
}

fn last(id: &str) -> &str {
    id.rsplit('/').next().filter(|l| !l.is_empty()).unwrap_or(id)
}

/// What a model is called where its provider isn't said beside it.
pub(super) fn name(models: &[Model], id: &str) -> String {
    let short = |m: &Model| match endpoint(&m.id) {
        Some(own) if own == m.name => last(own).to_string(),
        _ => m.name.clone(),
    };
    let Some(m) = models.iter().find(|m| m.id == id && offered(m)) else {
        return last(endpoint(id).unwrap_or(id)).to_string();
    };
    let said = short(m);
    let twin = models.iter().any(|o| offered(o) && o.id != m.id && short(o) == said);
    match &m.connection {
        _ if !twin => said,
        Some(c) => format!("{said} from {}", c.name),
        None => m.id.clone(),
    }
}

fn label(models: &[Model], slot: &Slot) -> String {
    let name = name(models, &slot.model);
    let m = models.iter().find(|m| m.id == slot.model);
    if m.is_some_and(|m| m.efforts.is_empty()) {
        name
    } else {
        format!("{name} · {}", slot.effort)
    }
}

fn names(a: &Assigned) -> String {
    let all = a.reviewers.iter().map(|r| label(&a.models, r));
    all.collect::<Vec<_>>().join(", ")
}

fn enabled(models: &[Model], slot: &Slot) -> bool {
    models.iter().filter(|m| offered(m) && m.id == slot.model).any(|m| {
        if m.efforts.is_empty() {
            m.effort == slot.effort
        } else {
            m.efforts.contains(&slot.effort)
        }
    })
}

/// The same reviewers whatever their order.
fn roster(slots: &[Slot]) -> Vec<(&str, &str)> {
    let mut all: Vec<_> = slots.iter().map(|s| (&*s.model, &*s.effort)).collect();
    all.sort_unstable();
    all
}

impl Amend {
    fn stale(&self, now: &Assigned) -> bool {
        self.before.revision != now.revision
            || self.before.head != now.head
            || roster(&self.before.reviewers) != roster(&now.reviewers)
    }

    /// Why the change can't be confirmed as it stands.
    pub(super) fn problem(&self, now: &Assigned, live: bool) -> Option<String> {
        let says = if !live {
            "Reconnect to check the reviewers."
        } else if self.stale(now) {
            "This change has been updated. Reopen to see the latest reviewers."
        } else if self.reading {
            "Checking the current reviewers…"
        } else if self.failed {
            "Couldn’t reload the reviewers."
        } else if !now.models.iter().any(offered) {
            "No enabled models are available to review."
        } else if self.after.is_empty() || self.after.len() > MOST {
            return Some(format!("Choose between 1 and {MOST} reviewers."));
        } else if !self.after.iter().all(|s| enabled(&now.models, s)) {
            "Replace or remove unavailable reviewers."
        } else if roster(&self.after) == roster(&now.reviewers) {
            "Choose a different model, effort or number of reviewers."
        } else {
            return None;
        };
        Some(says.into())
    }
}

/// The reviewers under the summary's Review, and what changes them.
pub fn line(cx: &Cx<App>, r: &Row, a: &Assigned, live: bool) -> El {
    let t = theme::of(cx);
    let (pull, before) = (r.pull(), a.clone());
    let open = move |s: &mut App, _: &mut Tx| {
        s.screens.pulls.amend = Some(Amend {
            pull: pull.clone(),
            after: before.reviewers.clone(),
            before: before.clone(),
            reading: true,
            failed: false,
            going: false,
        });
        s.send(Ask::Read(Read::One(pull.clone())).into());
    };
    let change = live.then(|| button(cx, "pull.reviewers", "Change reviewers", Kind::Secondary, open));
    row()
        .w_full()
        .flex_wrap()
        .items_center()
        .gaps(4.0, 8.0)
        .child(
            text(names(a))
                .font(theme::sm())
                .color(t.quiet)
                .wrap()
                .min_w(0.0)
                .max_w_frac(1.0),
        )
        .children(change.map(|c| c.build()))
}

fn close(s: &mut App, _: &mut Tx) {
    let p = &mut s.screens.pulls;
    if p.amend.as_ref().is_some_and(|a| !a.going) {
        p.amend = None;
    }
}

fn confirm(s: &mut App, _: &mut Tx) {
    let live = matches!(s.conn, Conn::Live { .. });
    let p = &mut s.screens.pulls;
    let Some(mut a) = p.amend.take() else { return };
    let now = p.kept(&a.pull).and_then(|k| k.one.as_ref()?.assigned.as_ref());
    let sure = !a.going && now.is_some_and(|now| a.problem(now, live).is_none());
    a.going |= sure;
    let act = sure.then(|| {
        let act = Act::Reviewers {
            head: a.before.head.clone(),
            revision: a.before.revision.clone(),
            reviewers: a.after.clone(),
        };
        Ask::Act(a.pull.clone(), act)
    });
    p.amend = Some(a);
    if let Some(act) = act {
        s.send(act.into());
    }
}

fn company(id: &str) -> String {
    match id {
        "claude" => "Claude".into(),
        "openai" => "OpenAI".into(),
        "google" => "Google Antigravity".into(),
        "xai" => "Grok Build".into(),
        other => other.to_string(),
    }
}

/// The models on offer for a place of the roster, by who makes them, with the levels each takes.
fn models(at: usize) -> impl Fn(&App) -> Vec<crate::kit::Item> + 'static {
    move |s| {
        let p = &s.screens.pulls;
        let now = p.amend.as_ref().and_then(|a| Some((a, p.kept(&a.pull)?)));
        let Some((a, now)) = now.and_then(|(a, k)| Some((a, k.one.as_ref()?.assigned.as_ref()?)))
        else {
            return Vec::new();
        };
        let on = a.after.get(at);
        let pick = |model: &str, effort: &str| {
            let slot = Slot {
                model: model.into(),
                effort: effort.into(),
            };
            move |s: &mut App, _: &mut Tx| {
                let Some(a) = &mut s.screens.pulls.amend else { return };
                match a.after.get_mut(at) {
                    Some(old) => *old = slot.clone(),
                    None => a.after.push(slot.clone()),
                }
            }
        };
        let of = |m: &Model| match &m.connection {
            Some(c) => c.name.clone(),
            None => company(&m.company),
        };
        let mut groups: Vec<(String, Vec<&Model>)> = Vec::new();
        for m in now.models.iter().filter(|m| offered(m)) {
            let of = of(m);
            match groups.iter_mut().find(|g| g.0 == of) {
                Some(g) => g.1.push(m),
                None => groups.push((of, vec![m])),
            }
        }
        let mut all = Vec::new();
        for (of, models) in groups {
            all.push(crate::kit::Item::Label(of));
            for m in models {
                let words = name(&now.models, &m.id);
                let mine = on.is_some_and(|s| s.model == m.id);
                let entry = if m.efforts.len() > 1 {
                    let level = |e: &String| {
                        let mine = mine && on.is_some_and(|s| s.effort == *e);
                        item(e.clone(), pick(&m.id, e)).checked(mine).into()
                    };
                    submenu(words, m.efforts.iter().map(level).collect())
                } else {
                    item(words, pick(&m.id, &m.effort))
                };
                all.push(entry.checked(mine).into());
            }
        }
        all
    }
}

pub fn layer(s: &App, cx: &mut Cx<App>) -> Option<El> {
    let p = &s.screens.pulls;
    let a = p.amend.as_ref()?;
    let now = p.kept(&a.pull)?.one.as_ref()?.assigned.as_ref()?;
    let t = theme::of(cx);
    let live = matches!(s.conn, Conn::Live { .. });
    let problem = a.problem(now, live);
    let locked = a.going || a.stale(now) || !live || !now.models.iter().any(offered);
    let head = |words: &str| {
        text(words.to_string())
            .font(theme::md().strong())
            .color(t.text)
    };
    let picker = |at: usize, slot: Option<&Slot>| {
        let key = format!("pull.reviewer.{at}");
        let (words, color) = match slot {
            Some(slot) => (label(&now.models, slot), t.text),
            None => ("Add reviewer".into(), t.quiet),
        };
        let called = match slot {
            Some(_) => format!("Reviewer {}: {words}", at + 1),
            None => words.clone(),
        };
        let el = row()
            .key(key.clone())
            .grow(1.0)
            .min_w(0.0)
            .items_center()
            .gap(8.0)
            .h(32.0)
            .pl(12.0)
            .pr(8.0)
            .radius(radius::SM)
            .fill(t.raised)
            .border(1.0, t.border)
            .role("combobox")
            .label(called)
            .child(
                text(words)
                    .font(theme::md())
                    .color(color)
                    .truncate()
                    .grow(1.0)
                    .min_w(0.0),
            )
            .child(icon(&icons::CHEVRON_DOWN, 14.0, t.quiet));
        if locked {
            return el.opacity(0.5).disabled(true);
        }
        el.focusable(true)
            .focus_ring(2.0, 1.0, t.focus)
            .on_press(move |s: &mut App, _: &mut Tx| {
                s.menu = Some(Menu::under(key.clone(), "Reviewers", models(at)).min_w(240.0));
            })
    };
    let slot = |(i, slot): (usize, &Slot)| {
        let off = (!enabled(&now.models, slot)).then(|| {
            text("Unavailable")
                .font(theme::xs())
                .color(t.warning)
                .nowrap()
        });
        let remove = (a.after.len() > 1 && !a.going && !a.stale(now)).then(|| {
            let words = format!("Remove {}", label(&now.models, slot));
            let press = move |s: &mut App, _: &mut Tx| {
                if let Some(a) = &mut s.screens.pulls.amend {
                    a.after.remove(i);
                }
            };
            let key = format!("pull.reviewer.{i}.remove");
            icon_button(cx, key, &icons::MINUS, words, 28.0, press)
        });
        row()
            .w_full()
            .items_center()
            .gap(8.0)
            .child(picker(i, Some(slot)))
            .children(off)
            .children(remove)
    };
    let more = (a.after.len() < MOST && now.models.iter().any(offered))
        .then(|| row().w_full().child(picker(a.after.len(), None)));
    let says = if a.going {
        "Changing reviewers…".into()
    } else {
        let sure = "Only these reviewers will be required for this change.";
        problem.clone().unwrap_or_else(|| sure.into())
    };
    let reload = (a.failed && live && !a.going && !a.stale(now)).then(|| {
        let pull = a.pull.clone();
        let again = move |s: &mut App, _: &mut Tx| {
            if let Some(a) = &mut s.screens.pulls.amend {
                (a.failed, a.reading) = (false, true);
            }
            s.send(Ask::Read(Read::One(pull.clone())).into());
        };
        button(cx, "pull.reviewers.reload", "Reload", Kind::Quiet, again).build()
    });
    let body = vec![
        col()
            .w_full()
            .gap(8.0)
            .child(head("Before"))
            .child(
                text(names(&a.before))
                    .font(theme::md())
                    .color(t.text)
                    .wrap(),
            )
            .child(head("After").mt(8.0))
            .children(a.after.iter().enumerate().map(slot))
            .children(more)
            .child(
                row()
                    .mt(8.0)
                    .items_center()
                    .gap(8.0)
                    .role("status")
                    .child(
                        text(says)
                            .font(theme::sm())
                            .color(t.quiet)
                            .wrap()
                            .min_w(0.0),
                    )
                    .children(reload),
            ),
    ];
    let of = words::full_ref(&a.pull.repo, a.pull.number);
    let foot = vec![
        button(cx, "pull.reviewers.cancel", "Cancel", Kind::Quiet, close)
            .disabled(a.going)
            .build(),
        button(cx, "pull.reviewers.go", "Confirm change", Kind::Primary, confirm)
            .busy(a.going)
            .disabled(problem.is_some())
            .build(),
    ];

    let d = Dialog {
        title: "Change reviewers".into(),
        words: Some(format!(
            "Only {of}. A fresh review will be required. Existing findings stay open."
        )),
        body,
        foot,
        width: 440.0,
    };
    Some(dialog(cx, "pull.amend", d, close))
}
