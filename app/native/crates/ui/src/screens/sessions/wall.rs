//! Every bot's screens on one page: those that ask for a person first, each with its picture beside why; then the live
//! ones as pictures side by side; then the ended ones as rows.

use link::calls::screens::{Act, Kind, Session};
use rune::{Align, Color, Cx, El, GridTrack, ScrollSpec, SurfaceFit, Tx, col, el, row, text};

use super::model::{self, Stands};
use super::{act, now, show};
use crate::State as App;
use crate::glyph::{Glyph, glyph, glyph_in};
use crate::icons::{self, icon};
use crate::kit::{self, button};
use crate::theme::{self, QUICK, Theme, Weight, radius};

/// How many of the ended show at first, and how many more each press adds.
const RECENT: usize = 12;
const TOP: f32 = 48.0;
/// From the page's edge to its words.
const SIDE: f32 = 24.0;
const MOST: f32 = 920.0;

/// How wide the page beside the sidebar is.
pub(super) fn wide(s: &App, cx: &Cx<App>) -> f32 {
    let side = s.shell.room();
    cx.window_size().0 - side
}

pub(super) fn view(s: &App, cx: &mut Cx<App>) -> El {
    let t = theme::of(cx);
    let me = &s.screens.sessions;
    let split = model::split(s.bots.iter().flat_map(|b| me.of(&b.id)));
    let none = split.asking.is_empty() && split.live.is_empty() && split.recent.is_empty();
    let detail = (!none).then(|| model::count(&split));
    let page = col().w_full().h_full().child(top(s, cx, detail));
    if none {
        return page.child(empty(s, cx));
    }
    let look = Look {
        s,
        t,
        now: now(s),
        inner: (wide(s, cx) - 2.0 * SIDE).max(320.0),
    };
    let mut body = col().w_full().px(SIDE).pt(8.0).pb(32.0);
    let mut first = true;
    let mut part = |title: &str, count: usize, color: Color, rows: El| {
        let head = heading(t, title, count, color, std::mem::take(&mut first));
        col().w_full().role("group").label(title.to_string()).child(head).child(rows)
    };
    if !split.asking.is_empty() {
        let rows: Vec<_> = split.asking.iter().map(|x| look.asking(cx, x)).collect();
        let rows = col().w_full().gap(16.0).children(rows);
        body = body.child(part("Needs you", split.asking.len(), t.warning, rows));
    }
    if !split.live.is_empty() {
        let columns = ((look.inner + 16.0) / 316.0).floor().max(1.0);
        let one = ((look.inner - 16.0 * (columns - 1.0)) / columns).floor();
        let tiles = split.live.iter().map(|x| look.tile(x, one));
        let grid = el()
            .w_full()
            .pt(4.0)
            .gaps(24.0, 16.0)
            .grid_columns(&vec![GridTrack::fixed(one); columns as usize])
            .children(tiles);
        body = body.child(part("Live", split.live.len(), t.quiet, grid));
    }
    if !split.recent.is_empty() {
        let shown = RECENT * (me.more + 1);
        let all = split.recent.len();
        let rows = split.recent.iter().take(shown).map(|x| look.recent(x));
        let more = (all > shown).then(|| {
            let says = format!("Show {} more", RECENT.min(all - shown));
            row()
                .pl(58.0)
                .mt(4.0)
                .gap(8.0)
                .items_center()
                .child(button(cx, "screens.more", says, kit::Kind::Quiet, |s: &mut App, _: &mut Tx| {
                    s.screens.sessions.more += 1;
                }).build())
                .child(text(format!("{shown} of {all}")).font(digits(theme::xs())).color(t.faint))
        });
        let rows = col().w_full().children(rows).children(more);
        body = body.child(part("Recent", all, t.quiet, rows));
    }
    page.child(
        col()
            .key("screens.wall")
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .scroll(ScrollSpec::default())
            .child(body),
    )
}

/// Digits of one width, so a time that runs doesn't push what stands beside it.
pub(super) fn digits(style: rune::TextStyle) -> rune::TextStyle {
    style.features("'tnum' 1")
}

fn top(s: &App, cx: &mut Cx<App>, detail: Option<String>) -> El {
    let t = theme::of(cx);
    let left = if s.shell.closed() { cx.chrome_insets().leading.max(12.0) } else { SIDE };
    let shut = s.shell.closed().then(|| {
        let open = |s: &mut App, _: &mut Tx| s.shell.close(false);
        kit::icon_button(cx, "sidebar.show", &icons::PANEL_LEFT, "Show the sidebar", 32.0, open)
            .help("Show the sidebar")
    });
    crate::shell::moves(row())
        .w_full()
        .h(TOP)
        .pl(left)
        .pr(12.0)
        .gap(8.0)
        .items_center()
        .children(shut)
        .child(
            text("Screens")
                .font(theme::body().strong().tracking(-0.15))
                .color(t.text)
                .role("heading"),
        )
        .children(detail.map(|d| text(d).font(digits(theme::xs())).color(t.quiet)))
        .child(el().grow(1.0))
        .children(super::new::can(s).then(|| {
            let new = |s: &mut App, _: &mut Tx| super::new::open(s);
            button(cx, "screens.new", "New screen", kit::Kind::Secondary, new).icon(&icons::PLUS).build()
        }))
}

fn heading(t: &'static Theme, title: &str, count: usize, color: Color, first: bool) -> El {
    let line = row()
        .w_full()
        .gap(8.0)
        .pt(16.0)
        .pb(8.0)
        .child(text(title.to_string()).font(theme::xs().strong()).color(color).role("heading"))
        .child(text(count.to_string()).font(digits(theme::xs())).color(t.faint));
    if first {
        return line;
    }
    col()
        .w_full()
        .pt(24.0)
        .child(line.border_sides([1.0, 0.0, 0.0, 0.0], t.hairline))
}

/// Nothing yet, not read yet, or not to be read: said in the page's middle.
fn empty(s: &App, cx: &mut Cx<App>) -> El {
    let me = &s.screens.sessions;
    let failed = me.failed.values().next();
    let waits = failed.is_none() && s.bots.iter().any(|b| !me.lists.contains_key(&b.id));
    let can = s.features.is_empty() || super::has(s, "browser_sessions");
    let (title, says): (&str, String) = if !can {
        (
            "This workspace shows no screens",
            "Its fleetd is older than this app. Update it and they show here.".into(),
        )
    } else if let Some(why) = failed {
        ("Couldn’t read the screens", reason(why))
    } else if waits {
        return el().grow(1.0);
    } else {
        (
            "No screens yet",
            "When an agent opens a browser, a device or the agents’ Mac, it shows here.".into(),
        )
    };
    said(cx, Glyph::Queued, title, says)
}

pub(super) fn reason(why: &link::conn::CallError) -> String {
    match &why.fix {
        Some(fix) => format!("{} {fix}", why.message),
        None => why.message.clone(),
    }
}

/// A page's one message: a mark on a tile, what it is and what to do.
pub(super) fn said(cx: &Cx<App>, mark: Glyph, title: &str, says: String) -> El {
    let t = theme::of(cx);
    let tile = row()
        .size(40.0, 40.0)
        .center()
        .radius(radius::MD)
        .fill(t.raised)
        .border(1.0, t.hairline)
        .child(glyph_in(t.quiet, mark, "empty", 3.0));
    col()
        .grow(1.0)
        .w_full()
        .items_center()
        .pt(cx.window_size().1 * 0.24)
        .child(tile)
        .child(text(title.to_string()).font(theme::md().strong()).color(t.text).mt(12.0).role("heading"))
        .child(
            text(says)
                .font(theme::md())
                .color(t.quiet)
                .wrap()
                .align(Align::Center)
                .max_w(328.0)
                .mt(4.0),
        )
}

/// What every row and tile is drawn with.
pub(super) struct Look<'a> {
    pub s: &'a App,
    pub t: &'static Theme,
    pub now: i64,
    /// How wide the page is between its sides.
    pub inner: f32,
}

/// What of its line a place says already.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Says {
    All,
    /// Its bot and computer stand over the picture.
    Less,
}

impl Look<'_> {
    fn open(&self, x: &Session) -> impl Fn(&mut App, &mut Tx) + 'static {
        let (bot, id) = (x.bot.clone(), x.id.clone());
        move |s: &mut App, tx: &mut Tx| {
            tx.instant();
            show(s, &bot, &id);
        }
    }

    fn bot(&self, x: &Session) -> &str {
        model::bot_title(&self.s.bots, x)
    }

    fn asking(&self, cx: &Cx<App>, x: &Session) -> El {
        let t = self.t;
        let (bot, id) = (x.bot.clone(), x.id.clone());
        let take = move |s: &mut App, _: &mut Tx| {
            act(s, Act::Take(id.clone()));
            show(s, &bot, &id);
        };
        let busy = self.s.screens.sessions.doing.contains(&Act::Take(x.id.clone()));
        let take = button(cx, format!("take.{}", x.id), "Take over", kit::Kind::Primary, take).busy(busy);
        let picture = self
            .thumb(x, 280.0, 175.0, radius::MD)
            .cursor(rune::Cursor::Pointer)
            .on_press(self.open(x));
        let picture = el().hover_group().child(picture);
        let words = col()
            .grow(1.0)
            .min_w(0.0)
            .gap(6.0)
            .pt(2.0)
            .child(
                text(x.purpose.clone())
                    .font(theme::md().strong())
                    .color(t.text)
                    .truncate()
                    .role("button")
                    .label(format!("Open {}", x.purpose))
                    .key(format!("open.{}", x.id))
                    .focusable(true)
                    .cursor(rune::Cursor::Pointer)
                    .on_press(self.open(x)),
            )
            .child(self.meta(x, Says::All))
            .children(x.wants.clone().map(|why| {
                text(why).font(theme::xs()).color(t.warning).wrap().max_lines(2).max_w(520.0)
            }))
            .child(
                row()
                    .gap(12.0)
                    .mt(8.0)
                    .items_center()
                    .child(take.build())
                    .child(
                        text("opens it with you in control")
                            .font(theme::xs())
                            .color(t.faint)
                            .truncate(),
                    ),
            );
        row()
            .w_full()
            .max_w(MOST)
            .gap(16.0)
            .pb(8.0)
            .items_start()
            .child(picture)
            .child(words)
    }

    fn tile(&self, x: &Session, wide: f32) -> El {
        let t = self.t;
        let place = model::place(x, &self.s.machines);
        let label = row()
            .w_full()
            .px(2.0)
            .gap(8.0)
            .child(text(self.bot(x).to_string()).font(theme::xs()).color(t.quiet).truncate().grow(1.0).min_w(0.0))
            .child(text(place).font(theme::xs()).color(t.faint).truncate());
        let words = col()
            .w_full()
            .px(2.0)
            .gap(3.0)
            .mt(10.0)
            .child(text(x.purpose.clone()).font(theme::md().medium()).color(t.text).truncate())
            .child(self.meta(x, Says::Less))
            .child(
                col().w_full().min_h(17.0).children(
                    model::doing(x).map(|d| text(d).font(theme::xs()).color(t.quiet).truncate()),
                ),
            );
        col()
            .w(wide)
            .min_w(0.0)
            .key(format!("screen.{}", x.id))
            .role("button")
            .label(format!("{}, {}", x.purpose, Stands::of(x).word()))
            .focusable(true)
            .focus_ring(2.0, 3.0, t.focus)
            .radius(radius::MD)
            .hover_group()
            .cursor(rune::Cursor::Pointer)
            .on_press(self.open(x))
            .child(label)
            .child(self.thumb(x, wide, (wide / 1.6).round(), radius::MD).mt(6.0))
            .child(words)
    }

    fn recent(&self, x: &Session) -> El {
        let t = self.t;
        row()
            .w_full()
            .max_w(MOST + 16.0)
            .ml(-8.0)
            .px(8.0)
            .py(6.0)
            .gap(12.0)
            .items_center()
            .radius(radius::ROW)
            .key(format!("screen.{}", x.id))
            .role("button")
            .label(format!("{}, {}", x.purpose, Stands::of(x).word()))
            .focusable(true)
            .focus_ring(2.0, -2.0, t.focus)
            .hover_group()
            .hover_fill(t.hover)
            .hover_motion(QUICK, QUICK)
            .cursor(rune::Cursor::Pointer)
            .on_press(self.open(x))
            .child(self.thumb(x, 64.0, 40.0, radius::SM))
            .child(
                col()
                    .grow(1.0)
                    .min_w(0.0)
                    .gap(2.0)
                    .child(text(x.purpose.clone()).font(theme::md()).color(t.quiet).truncate())
                    .child(self.meta(x, Says::All)),
            )
    }

    /// Where it stands, whose it is, its bot and computer, and how long.
    fn meta(&self, x: &Session, says: Says) -> El {
        let t = self.t;
        let stands = Stands::of(x);
        let all = says == Says::All;
        let place = all.then(|| model::place(x, &self.s.machines));
        let quiet = |words: &str, color| text(words.to_string()).font(theme::xs()).color(color);
        let time = quiet(&model::time(x, self.now), t.faint).font(digits(theme::xs()));
        let dot = || quiet("·", t.faint);
        let mut line = row()
            .w_full()
            .gap(8.0)
            .items_center()
            .child(state(t, x))
            .children((!all || self.inner >= 720.0).then(|| whose(self.s, t, x).map(El::shrink)).flatten());
        if all {
            line = line
                .child(dot())
                .child(quiet(&self.bot(x), t.quiet).truncate())
                .children(place.into_iter().flat_map(|p| [dot(), quiet(&p, t.faint).truncate()]));
        }
        if stands == Stands::Asking && all {
            return line.child(dot()).child(time);
        }
        line.child(el().grow(1.0)).child(time)
    }

    /// Its last small picture. A phone stands in the middle, its corners round.
    pub(super) fn thumb(&self, x: &Session, w: f32, h: f32, round: f32) -> El {
        let t = self.t;
        let kind = model::kind(x);
        let stands = Stands::of(x);
        let small = w < 100.0;
        let frame = el().size(w, h).radius(round).center();
        let Some(pixels) = self.s.screens.sessions.feed.small(&x.id) else {
            let word = match stands {
                Stands::Lost => "recording lost",
                Stands::Expired => "expired",
                Stands::Saving => "saving",
                _ => model::kind_word(kind),
            };
            let word = (!small).then(|| text(word).font(theme::xs()).color(t.faint));
            return frame.fill(t.hover).child(
                row()
                    .gap(6.0)
                    .items_center()
                    .child(icon(kind_icon(kind), if small { 14.0 } else { 16.0 }, t.faint))
                    .children(word),
            );
        };
        let edge = if stands == Stands::Asking && !small { t.warning.alpha(0.5) } else { t.hairline };
        let frame = frame.fill(t.inset);
        let shown = if model::is_phone(kind) {
            let (pw, ph) = pixels.size();
            let tall = if small { h - 6.0 } else { h - 16.0 };
            let across = (tall * pw as f32 / ph.max(1) as f32).min(w - 16.0);
            let round = if small { 3.0 } else { radius::MD };
            frame.child(
                el().size(across, tall)
                    .radius(round)
                    .pixels_fit(&pixels, SurfaceFit::Fill)
                    .child(rim(round, t.border))
                    .children((!small).then(|| {
                        // The phone around its picture.
                        let out = Some(-4.0);
                        el().pin(out, out, out, out).inert().radius(round + 4.0).border(1.0, t.border)
                    })),
            )
        } else {
            frame
                .pixels_fit(&pixels, SurfaceFit::Fill)
                .surface_anchor(Align::Center, Align::Start)
        };
        let shown = shown.child(rim(round, edge).group_border(t.border));
        if stands.is_live() {
            shown
        } else {
            shown.grayscale(0.6).opacity(if t.dark { 0.55 } else { 0.72 })
        }
    }
}

/// The edge of a picture, over it: a border of the picture's own is drawn under it.
pub(super) fn rim(round: f32, edge: Color) -> El {
    el().pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).inert().radius(round).border(1.0, edge)
}

pub(super) fn kind_icon(kind: &Kind) -> &'static rune::Icon {
    match kind {
        Kind::Android | Kind::Ios => &icons::SMARTPHONE,
        Kind::Mac => &icons::LAPTOP,
        Kind::Linux => &icons::MONITOR,
        _ => &icons::GLOBE,
    }
}

pub(super) fn tone(t: &Theme, stands: Stands) -> Color {
    match stands {
        Stands::Asking => t.warning,
        Stands::Yours => t.text,
        Stands::Lost => t.danger,
        _ => t.quiet,
    }
}

/// Its mark and where it stands, in a word.
pub(super) fn state(t: &'static Theme, x: &Session) -> El {
    let stands = Stands::of(x);
    let style = theme::xs();
    let style = match stands {
        Stands::Asking | Stands::Yours => style.strong(),
        _ => style,
    };
    row()
        .gap(6.0)
        .items_center()
        .child(glyph(t, stands.glyph(), &x.id, 2.0))
        .child(text(stands.word()).font(style).color(tone(t, stands)))
}

/// Its agent, by what it thinks with and its title, or the person who opened it; nothing for one's own.
pub(super) fn whose(s: &App, t: &'static Theme, x: &Session) -> Option<El> {
    let owner = model::owner(x, &s.screens.sessions.agents);
    if owner.person && Stands::of(x) == Stands::Yours {
        return None;
    }
    let pill = owner.agent.and_then(|a| {
        let model = a.model.as_deref().filter(|m| !m.is_empty())?;
        let color = match a.role.as_str() {
            "implementer" | "writer" => t.role_implementer,
            "reviewer" => t.role_reviewer,
            "verifier" => t.role_verifier,
            _ => t.role_lead,
        };
        Some(
            row()
                .h(18.0)
                .px(8.0)
                .items_center()
                .radius(radius::PILL)
                .fill(color.alpha(0.1))
                .child(text(model.to_string()).font(theme::xs()).color(color)),
        )
    });
    Some(
        row()
            .gap(6.0)
            .min_w(0.0)
            .items_center()
            .children(pill)
            .child(text(owner.title.to_string()).font(theme::xs()).color(t.quiet).truncate().min_w(0.0)),
    )
}
