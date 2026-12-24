//! A bot's screens as the panel lists them, among its agents.

use link::calls::screens::{Act, Session, Stage, Wait};
use link::model::BotId;
use rune::{Align, Cx, El, SurfaceFit, Tx, col, el, row as line, text};

use super::model::{self, Stands};
use super::wall::{digits, rim, tone};
use super::{act, now};
use crate::State as App;
use crate::glyph::{Glyph, glyph};
use crate::icons;
use crate::kit::{self, button, icon_button};
use crate::theme::{self, QUICK, Weight, radius};

/// What a bot has open or on its way, those that ask first; nothing without any. The ended ones are `row`s 
/// folded under them.
pub fn group(s: &App, cx: &mut Cx<App>) -> Option<El> {
    let t = theme::of(cx);
    let bot = s.open.as_ref()?;
    let me = &s.screens.sessions;
    let split = model::split(me.of(bot));
    let live: Vec<&Session> = split.asking.into_iter().chain(split.live).collect();
    let waits = me.lists.get(bot).map_or(&[][..], |l| &l.waits);
    let new = super::new::can(s);
    if live.is_empty() && waits.is_empty() && split.recent.is_empty() && !new {
        return None;
    }
    let count = (live.len() + waits.len()).to_string();
    let all = |s: &mut App, tx: &mut Tx| {
        tx.instant();
        super::all(s);
    };
    let head = line()
        .w_full()
        .h(28.0)
        .px(10.0)
        .gap(8.0)
        .items_center()
        .child(text("Screens").font(theme::xs().medium()).color(t.quiet).role("heading"))
        .child(text(count).font(digits(theme::xs())).color(t.faint))
        .child(el().grow(1.0))
        .child(
            icon_button(cx, "screens.all", &icons::LAYOUT_GRID, "All screens", 24.0, all)
                .help("All screens: every bot’s, side by side"),
        )
        .children(new.then(|| {
            let new = |s: &mut App, _: &mut Tx| super::new::open(s);
            icon_button(cx, "screens.new", &icons::PLUS, "New screen", 24.0, new)
                .help("New screen: a browser or a device of your own, for this bot")
        }));
    let waits: Vec<_> = waits.iter().map(|w| wait(s, cx, w)).collect();
    let rows: Vec<_> = live.into_iter().map(|x| row(s, cx, x)).collect();
    let ended = split.recent.len();
    let open = me.ended;
    let fold = (ended > 0).then(|| {
        let toggle = |s: &mut App, _: &mut Tx| s.screens.sessions.ended ^= true;
        kit::fold(t, "screens.ended", "Recent", ended, open, toggle)
    });
    let past: Vec<_> = split.recent.into_iter().filter(|_| open).map(|x| row(s, cx, x)).collect();
    Some(col().w_full().child(head).children(waits).children(rows).children(fold).children(past))
}

/// One's last small picture, `size` large; none where none came.
pub fn small(s: &App, cx: &mut Cx<App>, x: &Session, (w, h): (f32, f32)) -> Option<El> {
    let t = theme::of(cx);
    let pixels = s.screens.sessions.feed.small(&x.id)?;
    let edge = if Stands::of(x) == Stands::Asking { t.warning.alpha(0.7) } else { t.hairline };
    let frame = el().size(w, h).radius(radius::XS).fill(t.inset).child(rim(radius::XS, edge));
    Some(if model::is_phone(model::kind(x)) {
        frame.pixels_fit(&pixels, SurfaceFit::Fit)
    } else {
        frame
            .pixels_fit(&pixels, SurfaceFit::Fill)
            .surface_anchor(Align::Center, Align::Start)
    })
}

/// One of a bot's screens. A press opens it beside the chat.
pub fn row(s: &App, cx: &mut Cx<App>, x: &Session) -> El {
    let t = theme::of(cx);
    let me = &s.screens.sessions;
    let (stands, now) = (Stands::of(x), now(s));
    let live = stands.is_live();
    let style = match stands {
        Stands::Asking => theme::sm().strong(),
        _ if live => theme::sm().medium(),
        _ => theme::sm(),
    };
    let under = match (stands, &x.wants, x.ended) {
        (Stands::Asking, Some(why), _) => {
            text(why.clone()).font(theme::xs()).color(t.warning).wrap().max_lines(2)
        }
        (Stands::Ended, _, Some(at)) => text(model::ago(now - at.0)).font(theme::xs()).color(t.quiet),
        (_, _, Some(at)) if !live => {
            text(format!("{} · {}", stands.word(), model::ago(now - at.0))).font(theme::xs()).color(t.quiet)
        }
        _ if super::own::out(s) && me.shown().is_some_and(|o| o.id == x.id) => {
            text(format!("{} · in its own window", stands.word())).font(theme::xs()).color(tone(t, stands))
        }
        _ => text(stands.word()).font(theme::xs()).color(tone(t, stands)),
    };
    let picture = small(s, cx, x, (64.0, 40.0)).filter(|_| live);
    let owner = model::owner(x, &me.agents);
    let ran = model::elapsed(model::ran(x, now));
    let site = x.step.as_ref().and_then(|s| s.url.as_deref()).and_then(crate::screens::panel::steps::site_of);
    let hover: Vec<String> = [Some(owner.title.to_string()), site, Some(ran)]
        .into_iter()
        .flatten()
        .filter(|w: &String| !w.is_empty())
        .collect();
    let (bot, id) = (x.bot.clone(), x.id.clone());
    line()
        .w_full()
        .px(10.0)
        .py(8.0)
        .gap(10.0)
        .mb(2.0)
        .items_center()
        .radius(radius::ROW)
        .key(format!("screens.row.{}", x.id))
        .role("button")
        .label(format!("{}, {}", x.purpose, stands.word()))
        .help(hover.join(" · "))
        .focusable(true)
        .focus_ring(2.0, -2.0, t.focus)
        .hover_fill(t.hover)
        .hover_motion(QUICK, QUICK)
        .cursor(rune::Cursor::Pointer)
        .on_press(move |s: &mut App, _: &mut Tx| s.screens.sessions.open(&bot, &id, super::Where::Beside))
        .child(
            col().grow(1.0).min_w(0.0).gap(3.0).child(
                line()
                    .w_full()
                    .gap(10.0)
                    .items_center()
                    .child(line().w(16.0).center().child(glyph(t, stands.glyph(), &x.id, 3.0)))
                    .child(
                        text(x.purpose.clone())
                            .font(style)
                            .color(if live { t.text } else { t.quiet })
                            .truncate()
                            .min_w(0.0),
                    ),
            ).child(col().w_full().pl(26.0).child(under)),
        )
        .children(picture)
}

/// One on its way: what and where, then how far it is, with a way out while it waits.
fn wait(s: &App, cx: &mut Cx<App>, w: &Wait) -> El {
    let t = theme::of(cx);
    let stage = w.stage.as_ref().unwrap_or(&Stage::Waiting);
    let (mark, says) = match stage {
        Stage::Failed => (Glyph::Failed, "Clear"),
        Stage::Starting | Stage::Installing => (Glyph::Working, ""),
        _ => (Glyph::Queued, "Cancel"),
    };
    let (title, place) = model::wait_line(w, &s.machines);
    let give = Act::GiveUp(w.id.clone());
    let busy = s.screens.sessions.doing.contains(&give);
    let out = (!says.is_empty()).then(|| {
        let press = move |s: &mut App, _: &mut Tx| act(s, give.clone());
        button(cx, format!("wait.{}", w.id), says, kit::Kind::Quiet, press).busy(busy).build()
    });
    line()
        .w_full()
        .px(10.0)
        .py(8.0)
        .gap(10.0)
        .items_center()
        .child(line().w(16.0).center().child(glyph(t, mark, &w.id, 3.0)))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(3.0)
                .child(text(title).font(theme::sm().medium()).color(t.text).truncate())
                .child(
                    text(place)
                        .font(theme::xs())
                        .color(if *stage == Stage::Failed { t.danger } else { t.quiet })
                        .wrap()
                        .max_lines(3),
                ),
        )
        .children(out)
}

impl super::State {
    /// Those of a bot that are over, newest first: `row`s for a fold.
    pub fn ended(&self, bot: &BotId) -> Vec<&Session> {
        model::split(self.of(bot)).recent
    }
}
