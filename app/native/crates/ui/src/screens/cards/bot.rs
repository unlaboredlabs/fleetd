//! A new bot a lead proposes: the bot itself, in the shape and colour it will have, its name and its repository, and
//! one row of controls that says where it is. It keeps its size in every state, so nothing under it moves.

use link::calls::approvals::hidden::{HIDDEN_WARNING, has_hidden};
use link::calls::approvals::proposal::{Proposal, Stage, details, repo_text};
use link::calls::approvals::words::{Tone, Tried, machine};
use link::calls::approvals::{Act, State as Stands};
use link::model::BotId;
use rune::{
    Align, Beat, Color, Cx, Easing, El, Icon, Key, LoopSpec, Sequence, Side, Tx, col, el, row, text,
};

use super::frame::{Paper, mix, tint};
use super::say::Say;
use super::{card_key, keep_focus};
use crate::State;
use crate::face::{self, Mood};
use crate::icons::{self, icon};
use crate::kit::{self, Kind};
use crate::theme::{self, QUICK, TRAVEL, Weight, radius};

const HIGH: f32 = 144.0;
const BOT: f32 = 140.0;

static GITHUB: Icon = Icon {
    name: "github",
    view: 16.0,
    body: r#"<path fill="currentColor" stroke="none" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/>"#,
};

/// The colour and the body a bot gets from its id, as every fleetd draws it (contracts.ts `botLookOf`).
pub fn look(id: &str) -> face::Look {
    let hash = (id.bytes()).fold(0x811c_9dc5_u32, |h, b| {
        (h ^ u32::from(b)).wrapping_mul(0x0100_0193)
    }) as usize;
    let (shapes, colors) = (face::SHAPES, face::COLORS);
    face::Look::new(
        id,
        colors[hash / shapes.len() % colors.len()],
        shapes[hash % shapes.len()],
    )
}

fn answer(s: &mut State, tx: &mut Tx, request: &str, yes: bool) {
    let tried = if yes { Tried::Create } else { Tried::Decline };
    if s.begin(request, tried) {
        keep_focus(request, tx);
        s.act(Act::Answer {
            request: request.into(),
            yes,
            confirmation: None,
        });
    }
}

pub fn card(p: &Paper, made: &Proposal, cx: &mut Cx<State>) -> El {
    let t = p.t;
    let computer = machine(&p.s.cards.machines, &made.machine);
    // An answer on its way already shows as given: only its failure brings the buttons back. How the request ended
    // can arrive before the answer's own reply, and always wins.
    let mut now = p.now.clone();
    if now.state == Stands::Open {
        now.state = match p.own.acting {
            Some(Tried::Create) => Stands::Approved,
            Some(Tried::Decline) => Stands::Denied,
            _ => now.state,
        };
    }
    let bot = (made.bot.as_deref()).and_then(|id| p.s.bots.iter().find(|b| b.id.project == id));
    let stage = Stage::of(&now, made, bot.is_some());
    let percent = (made.bot.as_ref()).and_then(|id| p.s.cards.clones.get(id).copied().flatten());
    let ended = matches!(
        stage,
        Stage::Declined | Stage::Withdrawn | Stage::Expired | Stage::Failed
    );
    // The hub said this person may not answer it.
    let forbidden = (p.own.failed.as_ref()).is_some_and(|(_, code)| code == "forbidden");
    let failed = p.failure(computer).filter(|_| !forbidden);
    let note = p
        .now
        .note
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty());
    // A card from before bots' ids were reserved says why in the lead's words, paths and all.
    let why = note.filter(|_| stage == Stage::Failed && made.bot.is_some());
    let waits = stage == Stage::Waiting;
    let hides = [Some(&made.title), made.repo.as_ref(), Some(&made.path)]
        .into_iter()
        .flatten()
        .any(|text| has_hidden(text, false));
    let line = if let Some(why) = why {
        Some((None, why.to_string()))
    } else if let Some((_, words, _)) = &failed {
        Some((Some(Tone::Danger), words.clone()))
    } else if waits && !p.live {
        Some((None, "You're offline.".into()))
    } else if let Some(note) = note.filter(|_| waits) {
        Some((Some(Tone::Warning), note.into()))
    } else {
        (waits && hides).then(|| (Some(Tone::Warning), HIDDEN_WARNING.into()))
    };
    let open = bot
        .filter(|_| stage == Stage::Created)
        .map(|b| b.id.clone());
    let can = p.free() && !forbidden;

    let side = col()
        .grow(1.0)
        .min_w(0.0)
        .h_full()
        .justify_between()
        .pt(14.0)
        .pr(12.0)
        .pb(12.0)
        .pl(if p.wide <= 400.0 { 12.0 } else { 16.0 })
        .child(words(p, made, line))
        .child(
            row()
                .w_full()
                .h(28.0)
                .items_center()
                .gap(if p.wide <= 360.0 { 0.0 } else { 4.0 })
                .children(acts(
                    p,
                    cx,
                    made,
                    stage,
                    percent,
                    &failed,
                    forbidden,
                    open.clone(),
                ))
                .child(more(p, stage != Stage::Creating)),
        );
    let id = p.request.to_string();
    let mut card = row()
        .key(card_key(p.request))
        .role("group")
        .label(format!("New bot: {}", made.title))
        .w_full()
        .max_w(460.0)
        .h(HIGH)
        .radius(radius::CARD)
        .clip_rounded(radius::CARD)
        .fill(t.raised)
        .border(1.0, t.hairline)
        .focusable(true)
        .on_key(move |s: &mut State, ev, tx: &mut Tx| {
            let here = tx.focused() == Some(card_key(&id).as_str());
            let yes = ev.key == Key::Enter && here;
            if !can || !(yes || ev.key == Key::Escape) {
                return false;
            }
            if !tx.key_repeat() {
                answer(s, tx, &id, yes);
            }
            true
        })
        .on_layout_tx(super::measured)
        .child(stand(p, cx, made, stage, ended))
        .child(side);
    // The card is the bot once it is there: a click anywhere on it opens it.
    if let Some(bot) = open {
        card = card.on_press(move |s: &mut State, _: &mut Tx| s.open_chat(bot.clone(), None));
    }
    let page = el().w_full().child(card);
    if !p.own.more {
        return page;
    }
    let id = p.request.to_string();
    let facts = facts(p, details(made, computer, stage, why));
    page.children(kit::popover(
        cx,
        &p.key("details"),
        &p.key("more"),
        Side::Bottom,
        Align::End,
        facts,
        move |s: &mut State, _: &mut Tx| s.cards.own(&id).more = false,
    ))
}

/// The bot rises from the card's foot, on a tint of its own colour.
fn stand(p: &Paper, cx: &Cx<State>, made: &Proposal, stage: Stage, ended: bool) -> El {
    let t = p.t;
    let (wide, scale) = match p.wide {
        w if w <= 360.0 => (72.0, 0.52),
        w if w <= 400.0 => (104.0, 0.74),
        _ => (152.0, 1.0),
    };
    let place = el().w(wide).h_full().clip_x();
    let Some(id) = &made.bot else {
        // No face is shown that the bot might not get.
        return place
            .fill(tint(t))
            .child(
                row()
                    .w_full()
                    .h_full()
                    .center()
                    .child(icon(&icons::PLUS, 28.0, t.quiet)),
            );
    };
    let look = look(id);
    let mood = match stage {
        Stage::Waiting | Stage::Approved => Mood::Idle,
        Stage::Creating => Mood::Working,
        Stage::Created => Mood::Done,
        _ => Mood::Asleep,
    };
    let fill = if ended {
        tint(t)
    } else {
        mix(t.raised, face::body(&look.color, t.dark), 0.18)
    };
    place.fill(fill).child(
        face::bot(cx, &look, mood, BOT)
            .origin(0.5, 0.8)
            .scale(scale)
            // The card's edge is inside its 144: 27 of the bot are under it.
            .absolute((wide - BOT) / 2.0, HIGH - 2.0 + 27.0 - BOT),
    )
}

fn words(p: &Paper, made: &Proposal, line: Option<(Option<Tone>, String)>) -> El {
    let t = p.t;
    let mut style = theme::xl().strong().lh(26.0);
    style.tracking = -0.3;
    let mut title = Say::new(t, style, t.text, false);
    title.exact(&made.title, false);
    let quiet = theme::md();
    let sub = row().w_full().items_center().gap(5.0).h(20.0);
    let sub = match &made.repo {
        None => sub.child(text("New bot").font(quiet).color(t.quiet)),
        Some(repo) => {
            let words = repo_text(repo);
            // Anywhere else names its host first.
            let github = !repo
                .split('/')
                .next()
                .is_some_and(|host| host.contains('.'));
            let mut name = Say::new(t, quiet, t.text, false);
            name.exact(&words, true);
            sub.children((p.wide > 400.0).then(|| text("New bot on").font(quiet).color(t.quiet)))
                .children(github.then(|| rune::icon(&GITHUB, 14.0).color(t.text).a11y_hidden()))
                .child(
                    name.build()
                        .max_lines(1)
                        .min_w(0.0)
                        .shrink()
                        .help_when_truncated(words),
                )
        }
    };
    let title = title
        .build()
        .role("heading")
        .max_lines(if line.is_some() { 1 } else { 2 })
        .help_when_truncated(made.title.clone());
    col()
        .w_full()
        .child(title)
        .child(sub)
        .children(line.map(|(tone, words)| {
            let mut say = Say::new(t, theme::sm(), p.tone(tone), false);
            say.marks(&words, false);
            let el = say.build().max_lines(2).help_when_truncated(words);
            if tone == Some(Tone::Danger) {
                el.role("alert")
            } else {
                el
            }
        }))
}

#[allow(clippy::too_many_arguments)]
fn acts(
    p: &Paper,
    cx: &Cx<State>,
    made: &Proposal,
    stage: Stage,
    percent: Option<u8>,
    failed: &Option<(Tried, String, bool)>,
    forbidden: bool,
    open: Option<BotId>,
) -> Vec<El> {
    let t = p.t;
    let word = |words: String, color: Color| text(words).font(theme::sm()).color(color);
    if stage == Stage::Waiting {
        if forbidden {
            return vec![word("You can't create bots".into(), t.quiet)];
        }
        let again = matches!(failed, Some((Tried::Create, _, true)));
        let press = |yes: bool| {
            let id = p.request.to_string();
            move |s: &mut State, tx: &mut Tx| answer(s, tx, &id, yes)
        };
        let yes = if again { "Try again" } else { "Create" };
        let off = !p.free();
        return vec![
            p.button(cx, "yes", yes, Kind::Primary, off, press(true)),
            p.button(cx, "no", "Not now", Kind::Quiet, off, press(false)),
        ];
    }
    let clones = made.repo.is_some();
    let words = stage.words(clones, percent);
    if stage == Stage::Creating {
        let mut style = theme::sm();
        style.features = "'tnum' 1";
        let percent = percent.filter(|_| clones);
        let said = text(words).font(style).color(t.quiet).role("status");
        let doing = if clones { "Cloning" } else { "Creating" };
        return vec![
            // As wide at 9 % as at 99 %, so the bar beside it stands still.
            if percent.is_some() {
                said.min_w(80.0)
            } else {
                said
            },
            bar(p, cx, percent).label(format!("{doing} {}", made.title)),
        ];
    }
    let color = if stage == Stage::Failed {
        t.danger
    } else {
        t.quiet
    };
    let mut all = Vec::new();
    let opens = open.is_some();
    if let Some(bot) = open {
        all.push(p.button(cx, "open", "Open", Kind::Primary, false, {
            move |s: &mut State, _: &mut Tx| s.open_chat(bot.clone(), None)
        }));
    }
    all.push(
        word(words, color)
            .role("status")
            .ml(if opens { 8.0 } else { 0.0 }),
    );
    all
}

/// The bar comes 240 ms in: what is made at once never shows one.
const COMES: &[Beat] = &[
    Beat::new(0.0).opacity(0.0),
    Beat::new(0.24).opacity(0.0),
    Beat::new(0.4)
        .opacity(1.0)
        .easing(Easing::cubic(0.22, 1.0, 0.36, 1.0)),
];

/// How far it is, as git reports it; with nothing to count, a bar that only says it works.
fn bar(p: &Paper, cx: &Cx<State>, percent: Option<u8>) -> El {
    let t = p.t;
    let fill = el()
        .key(p.key("made"))
        .h(3.0)
        .radius(1.5)
        .fill(t.accent_fill);
    let track = el()
        .key(p.key("bar"))
        .role("progressbar")
        .grow(1.0)
        .min_w(24.0)
        .h(3.0)
        .mr(8.0)
        .ml(4.0)
        .radius(1.5)
        .clip_rounded(1.5)
        .fill(t.hairline)
        .looping(LoopSpec::sequence(Sequence::new(COMES)));
    match percent {
        Some(percent) => track
            .range_value(f64::from(percent), 0.0, 100.0)
            .child(fill.w_frac(f32::from(percent) / 100.0).motion(TRAVEL)),
        None if cx.is_reduced_motion() => track.child(fill.w_full().opacity(0.35)),
        None => track.child(fill.w_frac(0.4).looping(LoopSpec::slide(
            1.4,
            [-1.0, 0.0],
            [2.5, 0.0],
        ))),
    }
}

/// All that Create makes, and where, one press away in every state. `alone` with the room beside it: a bar takes that
/// room itself.
fn more(p: &Paper, alone: bool) -> El {
    let t = p.t;
    let id = p.request.to_string();
    let color = if p.own.more { t.text } else { t.quiet };
    row()
        .grow(if alone { 1.0 } else { 0.0 })
        .justify_end()
        .child(
            row()
                .key(p.key("more"))
                .role("button")
                .label("Details")
                .expanded(p.own.more)
                .focusable(true)
                .items_center()
                .gap(3.0)
                .py(2.0)
                .pl(if p.wide <= 360.0 { 4.0 } else { 8.0 })
                .radius(radius::XS)
                .hover_group()
                .hover_motion(QUICK, QUICK)
                .on_press(move |s: &mut State, _: &mut Tx| {
                    let own = s.cards.own(&id);
                    own.more = !own.more;
                })
                .child(
                    text("Details")
                        .font(theme::sm())
                        .color(color)
                        .group_color(t.text),
                )
                .child(icon(&icons::CHEVRON_DOWN, 12.0, color).group_color(t.text)),
        )
}

fn facts(p: &Paper, all: Vec<(&'static str, String)>) -> El {
    let t = p.t;
    let widest = all.iter().map(|(label, _)| label.len()).max().unwrap_or(0) as f32;
    col()
        .gap(6.0)
        .children(all.into_iter().map(|(label, value)| {
            let mut say = Say::new(t, theme::sm(), t.text, false);
            if label == "Folder" {
                say.mono(&value);
            } else {
                say.exact(&value, false);
            }
            row()
                .w_full()
                .gap(14.0)
                .child(text(label).font(theme::sm()).color(t.quiet).w(widest * 7.0))
                .child(say.build().grow(1.0).min_w(0.0))
        }))
}

#[cfg(test)]
mod tests {
    use super::look;

    #[test]
    fn a_bot_gets_the_look_every_fleetd_gives_it() {
        // From today's `botLookOf`.
        for (id, color, shape) in LOOKS {
            let got = look(id);
            assert_eq!((&*got.color, &*got.shape), (color, shape), "{id}");
        }
    }

    const LOOKS: [(&str, &str, &str); 4] = [
        ("b9", "green", "pebble"),
        ("garden", "purple", "toast"),
        ("0d9f3c1e-5b7a-4a51-9b0e-1f2a3c4d5e6f", "pink", "kitty"),
        ("ünï", "blue", "ghost"),
    ];
}
