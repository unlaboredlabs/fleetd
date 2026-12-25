//! A card laid out: who asks and for what, the thing itself on a sheet, and the answers under it, where how it went
//! takes their place. What a bot wrote stands in quotation marks; what fleetd says is never in them.

use link::calls::approvals::hidden::{HIDDEN_WARNING, has_hidden, unquoted};
use link::calls::approvals::words::{Tone, Tried, failure};
use link::calls::approvals::{Item, Now, Run};
use rune::{Color, Cursor, Cx, El, Icon, TextEdit, Tx, col, row, text, text_input};

use super::Own;
use super::say::Say;
use crate::face::{self, Mood};
use crate::icons::{self, icon};
use crate::kit::Selects;
use crate::theme::{self, QUICK, Theme, Weight, radius};
use crate::{State, kit};

pub const WIDTH: f32 = 520.0;

/// `t` of the way from `a` to `b`, as CSS mixes in oklab.
pub fn mix(a: Color, b: Color, t: f32) -> Color {
    let (a, b) = (a.to_oklab(), b.to_oklab());
    Color::from_oklab(std::array::from_fn(|i| a[i] + (b[i] - a[i]) * t))
}

/// A sheet's quieter parts: its edge, its address, what is typed.
pub fn tint(t: &Theme) -> Color {
    mix(t.raised, t.text, 0.05)
}

/// What a yes leads to, in fleetd's words.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sign {
    Undo,
    Money,
    Secret,
    Access,
    Send,
    Write,
    Site,
    Click,
    Once,
    Blocked,
    Vault,
    Variables,
}

/// The arrow that takes a thing back, crossed out: there is no way back.
static NO_WAY_BACK: Icon = Icon {
    name: "no-way-back",
    view: 24.0,
    body: r#"<g fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 4.5v4.75h4.75"/><path d="M3.9 9.2a8.6 8.6 0 1 1-.4 4.3"/><path d="m9.75 9.75 4.75 4.75m0-4.75-4.75 4.75"/></g>"#,
};

impl Sign {
    fn mark(self) -> (&'static Icon, &'static str) {
        match self {
            Sign::Undo => (&NO_WAY_BACK, "Can't be undone"),
            Sign::Money => (&icons::CREDIT_CARD, "Costs money"),
            Sign::Secret => (&icons::KEY_ROUND, "Uses a secret"),
            Sign::Access => (&icons::USER_PLUS, "Gives access"),
            Sign::Send => (&icons::SEND, "Sends"),
            Sign::Write => (&icons::PEN_LINE, "Makes a change"),
            Sign::Site => (&icons::GLOBE, "First visit"),
            Sign::Click => (&icons::MOUSE_POINTER_CLICK, "Last step"),
            Sign::Once => (&icons::TERMINAL, "Runs once"),
            Sign::Blocked => (&icons::SHIELD_ALERT, "Blocked"),
            Sign::Vault => (&icons::VAULT, "Into the workspace vault"),
            Sign::Variables => (&icons::KEY_ROUND, "Into the bot's variables"),
        }
    }
}

/// The bot that asks.
fn who(s: &State) -> &str {
    s.asking().map_or("The lead", |bot| &bot.title)
}

/// Who asks, and for what.
pub fn head(s: &State, t: &'static Theme, cx: &Cx<State>, wants: impl FnOnce(&mut Say)) -> El {
    let mut say = Say::new(t, theme::md(), t.quiet, false);
    say.strong(|say| {
        say.marks(who(s), false);
    });
    say.own(" ");
    wants(&mut say);
    let face = s.asking().map(|bot| {
        let look = face::Look::new(&bot.id.project, &bot.color, &bot.shape);
        // A bot's face sits high in its box: down to the middle of the words.
        rune::el()
            .size(20.0, 20.0)
            .child(face::bot(cx, &look, Mood::Idle, 20.0).absolute(0.0, 1.0))
    });
    row()
        .w_full()
        .items_center()
        .gap(8.0)
        .children(face)
        .child(say.build().grow(1.0).min_w(0.0))
}

/// A sheet with nothing on it.
pub fn paper(t: &Theme) -> El {
    row()
        .w_full()
        .items_stretch()
        .radius(radius::CARD)
        .clip_rounded(radius::CARD)
        .fill(t.raised)
        .border(1.0, t.border)
        .padding(1.0)
}

/// The bot's own words, as the bot's. A long one reads as a page does, its first sentence over the rest. `done`: it was
/// answered, and is as quiet as the rest of its card.
pub fn said(t: &'static Theme, done: bool, words: &str, code: bool) -> Vec<El> {
    const TITLE: usize = 150;
    let all = unquoted(words.trim());
    let long = all.chars().count();
    let say = |style| Say::new(t, style, t.text, done);
    let draw = |say: &mut Say, text: &str| {
        if code {
            say.prose(text);
        } else {
            say.marks(text, false);
        }
    };
    let end = (long > TITLE).then(|| first_sentence(&all)).flatten();
    let Some(end) = end else {
        let mut say = say(if long > TITLE * 2 {
            theme::body().strong()
        } else {
            title()
        });
        say.own("“");
        draw(&mut say, &all);
        say.own("”");
        return vec![say.even().build().role("heading")];
    };
    let mut head = say(title());
    head.own("“");
    draw(&mut head, &all[..end]);
    let mut rest = say(theme::body());
    draw(&mut rest, all[end..].trim());
    rest.own("”");
    vec![head.even().build().role("heading"), rest.build()]
}

/// What every part of one card is drawn with.
pub struct Paper<'a> {
    pub t: &'static Theme,
    pub s: &'a State,
    pub item: &'a Item,
    pub request: &'a str,
    /// The exact command, as the hub has it now.
    pub run: Option<&'a Run>,
    pub own: &'a Own,
    /// It waits for an answer.
    pub open: bool,
    /// The workspace is there to answer.
    pub live: bool,
    /// It was shown here while it waited, and stays the card it was.
    pub stays: bool,
    /// It was answered here and stays as it was, quieter.
    pub done: bool,
    /// The hub's line about it; once answered, the one it had.
    pub note: Option<String>,
    /// Why nothing could be given while it was open.
    pub problem: Option<String>,
    /// How it went, where the answers were.
    pub went: Option<(Tone, String)>,
    pub now: Now,
    /// How wide the card is.
    pub wide: f32,
}

impl Paper<'_> {
    pub fn key(&self, part: &str) -> String {
        format!("card:{}:{part}", self.request)
    }

    /// Nothing is on its way, and an answer can go.
    pub fn free(&self) -> bool {
        self.open && self.live && self.own.acting.is_none() && self.own.sent.is_none()
    }

    /// The whole card. It holds the focus while an answer is on its way; `keys` takes Enter and Escape.
    pub fn page(
        &self,
        label: &str,
        parts: Vec<El>,
        keys: impl Fn(&mut State, &rune::KeyEvent, &mut Tx) -> bool + 'static,
    ) -> El {
        col()
            .key(super::card_key(self.request))
            .role("group")
            .label(label.to_string())
            .w_full()
            .max_w(WIDTH)
            .py(12.0)
            .gap(8.0)
            .focusable(true)
            .on_key(keys)
            .on_layout_tx(super::measured)
            .children(parts)
    }

    pub fn say(&self, style: rune::TextStyle) -> Say {
        Say::new(self.t, style, self.t.text, self.done)
    }

    /// Where a long text is, among all the cards.
    pub fn place(&self, place: &str) -> String {
        format!("{}:{place}", self.request)
    }

    /// Whether what is at `place` was opened whole.
    pub fn whole(&self, place: &str) -> bool {
        self.s.cards.long.contains(&self.place(place))
    }

    /// `text`, its start alone while it is long and not opened.
    pub fn long(&self, say: &mut Say, place: &str, text: &str, lines: bool) {
        say.long(self.whole(place), self.place(place), text, lines);
    }

    pub fn head(&self, cx: &Cx<State>, wants: impl FnOnce(&mut Say)) -> El {
        head(self.s, self.t, cx, wants)
    }

    /// Left of the sheet's words: what a yes leads to.
    fn sign(&self, sign: Sign) -> El {
        let t = self.t;
        let (glyph, words) = sign.mark();
        let grave = matches!(sign, Sign::Undo | Sign::Blocked) && !self.done;
        let (fill, mark, quiet) = match (grave, self.done) {
            (true, _) => (mix(t.raised, t.danger, 0.09), t.danger, t.danger),
            (_, true) => (tint(t), t.quiet, t.quiet),
            _ => (tint(t), t.text, t.quiet),
        };
        col()
            .w(88.0)
            .items_center()
            .gap(6.0)
            .px(8.0)
            .py(16.0)
            .fill(fill)
            .child(
                rune::icon(glyph, 26.0)
                    .icon_stroke_scale(0.75)
                    .color(mark)
                    .a11y_hidden(),
            )
            .child(
                text(words)
                    .font(theme::sm().lh(16.0))
                    .color(quiet)
                    .wrap()
                    .align(rune::Align::Center),
            )
    }

    /// The thing itself: `bar` over it, `fields` at its foot, both edge to edge.
    pub fn sheet(
        &self,
        sign: Option<Sign>,
        bar: Option<El>,
        about: Vec<El>,
        fields: Option<El>,
    ) -> El {
        let body = col()
            .grow(1.0)
            .min_w(0.0)
            .children(bar)
            .child(
                col()
                    .w_full()
                    .gap(6.0)
                    .pt(14.0)
                    .px(16.0)
                    .pb(16.0)
                    .children(about),
            )
            .children(fields);
        self.paper()
            .children(sign.map(|sign| self.sign(sign)))
            .child(body)
    }

    /// The sheet with nothing on it.
    pub fn paper(&self) -> El {
        paper(self.t)
    }

    pub fn said(&self, words: &str, code: bool) -> Vec<El> {
        said(self.t, self.done, words, code)
    }

    /// What the card is about, by name: a site, a file, a sum.
    pub fn title(&self, style: rune::TextStyle, words: impl FnOnce(&mut Say)) -> El {
        let mut say = self.say(style);
        words(&mut say);
        say.even().build().role("heading")
    }

    /// Words on the sheet that are no title.
    pub fn line(&self, style: rune::TextStyle, words: impl FnOnce(&mut Say)) -> El {
        let mut say = self.say(style);
        words(&mut say);
        say.build()
    }

    /// What fleetd knows of it.
    pub fn facts(&self, words: impl FnOnce(&mut Say)) -> El {
        self.note(None, words)
    }

    pub fn note(&self, tone: Option<Tone>, words: impl FnOnce(&mut Say)) -> El {
        let mut say = Say::new(self.t, theme::md(), self.tone(tone), self.done);
        words(&mut say);
        say.even().build()
    }

    pub fn tone(&self, tone: Option<Tone>) -> Color {
        match tone {
            Some(Tone::Danger) => self.t.danger,
            Some(Tone::Warning) => self.t.warning,
            _ => self.t.quiet,
        }
    }

    /// What the card shows holds a character that hides or reorders text. `more`: names the item doesn't carry.
    pub fn hidden(&self, more: &[&str]) -> Option<El> {
        let note = self.note.as_deref().is_some_and(|n| has_hidden(n, true));
        (self.item.hidden || note || more.iter().any(|m| has_hidden(m, false))).then(|| {
            text(HIDDEN_WARNING)
                .font(theme::sm().strong())
                .color(if self.done {
                    self.t.quiet
                } else {
                    self.t.warning
                })
        })
    }

    /// The hub's line: why it is open again, or why it didn't run.
    pub fn hubs_note(&self, tone: Option<Tone>) -> Option<El> {
        let note = self.note.as_deref()?;
        Some(self.note(tone, |s| {
            s.prose(note);
        }))
    }

    /// What was tried and didn't go through, and whether trying again can help.
    pub fn failure(&self, machine: &str) -> Option<(Tried, String, bool)> {
        let (tried, code) = self.own.failed.as_ref().filter(|_| self.open)?;
        let (words, again) = failure(*tried, code, machine);
        let words = self.own.why.clone().unwrap_or(words);
        Some((*tried, words, again))
    }

    /// The site's real address, as a browser shows it: never the name it gives itself.
    pub fn address(&self, domain: &str) -> El {
        let t = self.t;
        let mut say = Say::new(t, theme::sm().mono(), t.text, self.done);
        say.exact(domain, true);
        row()
            .w_full()
            .min_h(34.0)
            .items_center()
            .gap(8.0)
            .px(16.0)
            .fill(tint(t))
            .child(icon(&icons::LOCK, 13.0, t.quiet))
            .child(say.build().grow(1.0).min_w(0.0))
    }

    /// The answers with what is said beside them, what goes with them, and what opens more. In a narrower chat the
    /// words beside the answers take the place of the rest, so the card stays as high.
    pub fn foot(&self, decide: Decide, aside: Option<Aside>, more: Option<More>) -> El {
        let narrow = self.wide <= 420.0;
        let long = decide.words.as_ref().map(|(_, w)| w.chars().count() >= 12);
        let beside = !decide.answers.is_empty() && long.is_some();
        let crowded = beside && (narrow || (self.wide <= 500.0 && long == Some(true)));
        // Under the answers the words have a line of their own.
        let under = narrow && beside && long == Some(true) && more.is_some();
        let tall = narrow && more.is_some();
        let alone = long.is_none() && aside.is_some() && self.wide < 372.0;
        let left = self.decide(decide, long, under);
        let aside = match aside {
            Some(Aside::Sealed(_)) if crowded => None,
            Some(Aside::Sealed(words)) => Some(self.sealed(words, !narrow)),
            // As high as the answers, whose line it stands on.
            Some(Aside::Choice(el)) => Some(el.h(28.0)),
            None => None,
        };
        let mut more = more.map(|m| m.build(self, crowded));
        if alone {
            more = more.map(|m| row().w_full().justify_end().child(m));
        }
        let gap = if narrow { 4.0 } else { 12.0 };
        // Only what stands last goes to the line's end: the rest stays beside the answers.
        let (left, aside) = match aside {
            Some(aside) if long.is_none() && more.is_some() => {
                let both = row().flex_wrap().items_center().gaps(4.0, gap);
                (both.child(left).child(aside), None)
            }
            aside => (left, aside),
        };
        let mut foot = row()
            .w_full()
            .justify_between()
            .gaps(4.0, gap)
            .child(left)
            .children(aside)
            .children(more);
        foot = if long.is_none() {
            foot.flex_wrap()
        } else {
            foot
        };
        if tall {
            foot.items_start().min_h(46.0)
        } else {
            foot.items_center()
        }
    }

    fn sealed(&self, words: &str, lock: bool) -> El {
        row()
            .h(28.0)
            .items_center()
            .gap(6.0)
            .children(lock.then(|| icon(&icons::LOCK, 13.0, self.t.quiet)))
            .child(text(words).font(theme::sm()).color(self.t.quiet))
    }

    fn decide(&self, d: Decide, long: Option<bool>, under: bool) -> El {
        let narrow = self.wide <= 420.0;
        let answers = (!d.answers.is_empty()).then(|| {
            row()
                .items_center()
                .gap(4.0)
                .children(d.answers)
                .key(self.key("answers"))
        });
        let Some((tone, words)) = d.words else {
            return row().min_h(28.0).items_center().children(answers);
        };
        let style = if narrow {
            theme::sm()
        } else {
            theme::md().lh(18.0)
        };
        let mut word = text(words.clone())
            .key(self.key("word"))
            .font(style)
            .color(self.tone(tone))
            .role(if tone == Some(Tone::Danger) {
                "alert"
            } else {
                "status"
            });
        if long == Some(true) || !self.open {
            word = word.wrap_anywhere();
        }
        if !self.open {
            // Two lines at most, the rest where the pointer rests.
            word = word.max_lines(2).help_when_truncated(words);
        }
        if under {
            return col()
                .grow(1.0)
                .min_w(0.0)
                .gap(4.0)
                .children(answers)
                .child(word.w_full());
        }
        // Two lines of it are as high as a button.
        row()
            .grow(1.0)
            .min_w(0.0)
            .min_h(28.0)
            .items_center()
            .gap(12.0)
            .children(answers)
            .child(word.grow(1.0).min_w(56.0).my(-4.0))
    }

    /// Machine text whole, as it runs or goes out: its long lines wrap, so nothing of it is out of sight.
    pub fn block(&self, part: &str, words: impl FnOnce(&mut Say)) -> El {
        let t = self.t;
        let mut say = Say::new(t, theme::sm().mono(), t.text, false);
        words(&mut say);
        col()
            .key(self.key(part))
            .w_full()
            .radius(radius::MD)
            .fill(t.inset)
            .border(1.0, t.hairline)
            .px(12.0)
            .py(8.0)
            .child(say.build().selects(t))
    }

    pub fn button<M>(
        &self,
        cx: &Cx<State>,
        part: &str,
        words: impl Into<String>,
        kind: kit::Kind,
        off: bool,
        press: impl rune::IntoPressHandler<M>,
    ) -> El {
        kit::button(cx, self.key(part), words, kind, press)
            .disabled(off)
            .build()
    }
}

/// What goes beside the answers.
pub enum Aside {
    /// Who never sees what is given, beside a lock.
    Sealed(&'static str),
    /// A choice that goes with them.
    Choice(El),
}

/// What is said where the answers are, and the answers while there are any.
#[derive(Default)]
pub struct Decide {
    pub answers: Vec<El>,
    pub words: Option<(Option<Tone>, String)>,
}

impl Decide {
    pub fn only(tone: Option<Tone>, words: impl Into<String>) -> Self {
        Self {
            words: Some((tone, words.into())),
            ..Self::default()
        }
    }

    /// How it went; a yes needs no colour, only what went wrong does.
    pub fn over(went: &Option<(Tone, String)>) -> Self {
        let Some((tone, words)) = went else {
            return Self::default();
        };
        let loud = matches!(tone, Tone::Danger | Tone::Warning);
        Self::only(loud.then_some(*tone), words.clone())
    }
}

/// The line that opens what is behind the card, and closes it again. Opening it answers nothing.
pub struct More {
    pub words: &'static str,
    /// None: it opens a layer of its own, so its arrow stays.
    pub open: Option<bool>,
    pub off: bool,
    pub press: rune::TxHandler,
}

impl More {
    fn build(self, p: &Paper, arrow_only: bool) -> El {
        let t = p.t;
        let arrow = icon(&icons::CHEVRON_RIGHT, 14.0, t.quiet).group_color(t.text);
        let arrow = if self.open == Some(true) {
            arrow.rotate(std::f32::consts::FRAC_PI_2)
        } else {
            arrow
        };
        let mut el = row()
            .key(p.key("more"))
            .role("button")
            .label(self.words)
            .h(28.0)
            .items_center()
            .justify_end()
            .gap(2.0)
            .mr(-4.0)
            .radius(radius::SM)
            .hover_group()
            .hover_motion(QUICK, QUICK)
            .cursor(Cursor::Default);
        if arrow_only {
            el = el.w(if p.wide <= 420.0 { 14.0 } else { 28.0 });
        } else {
            el = el.child(
                text(self.words)
                    .font(theme::sm())
                    .color(t.quiet)
                    .group_color(t.text),
            );
        }
        el = el.child(arrow);
        if let Some(open) = self.open {
            el = el.expanded(open);
        }
        if self.off {
            el.disabled(true)
        } else {
            el.on_press(self.press)
        }
    }
}

/// An item answered before it was ever shown here: one line saying how it went, and the card under it once opened.
pub fn folded(t: &'static Theme, request: &str, tone: Tone, words: String, open: bool) -> El {
    let ink = match tone {
        Tone::Danger => t.danger,
        Tone::Warning => t.warning,
        _ if open => t.text,
        _ => t.quiet,
    };
    let over = if matches!(tone, Tone::Danger | Tone::Warning) {
        ink
    } else {
        t.text
    };
    let mut style = theme::xs().medium();
    style.tracking = 0.13;
    let id = request.to_string();
    row().w_full().justify_center().child(
        row()
            .key(format!("card:{request}:fold"))
            .role("button")
            .label(words.clone())
            .expanded(open)
            .max_w_full()
            .px(10.0)
            .py(3.0)
            .radius(radius::SM)
            .hover_group()
            .hover_fill(t.hover)
            .hover_motion(QUICK, QUICK)
            .on_press(move |s: &mut State, _: &mut Tx| {
                let own = s.cards.own(&id);
                own.opened = !own.opened;
            })
            .child(
                text(words)
                    .font(style)
                    .color(ink)
                    .group_color(over)
                    .truncate(),
            ),
    )
}

/// 18/24, a little closer.
pub fn title() -> rune::TextStyle {
    let mut style = theme::lg().strong();
    style.tracking = -0.18;
    style
}

pub fn code_title() -> rune::TextStyle {
    let mut style = theme::lg().medium().mono();
    style.size = 17.0;
    style.tracking = -0.34;
    style
}

/// A sum of money, or an event's day.
pub fn figure() -> rune::TextStyle {
    rune::TextStyle {
        tracking: -1.02,
        features: "'tnum' 1",
        ..rune::TextStyle::new(34.0, 600.0).lh(40.0)
    }
}

/// Where the first sentence of `text` ends, when more follows it.
fn first_sentence(text: &str) -> Option<usize> {
    let mut chars = text.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if matches!(c, '.' | '!' | '?') && chars.peek().is_some_and(|(_, n)| n.is_whitespace()) {
            return Some(i + 1);
        }
    }
    None
}

/// One line to type on, edge to edge at a sheet's foot: its own lower edge says it has the focus.
pub struct Line<'a> {
    pub part: &'a str,
    pub label: &'a str,
    pub place: &'a str,
    pub edit: &'a TextEdit,
    /// The variable it sets, before what is typed.
    pub sets: Option<&'a str>,
    pub high: f32,
}

impl Line<'_> {
    /// `submit`: what Enter does; none while nothing can be given. Once it is answered nothing can be typed, and
    /// nothing that was shows.
    pub fn build(
        self,
        p: &Paper,
        at: impl for<'a> Fn(&'a mut State) -> &'a mut TextEdit + 'static,
        submit: Option<impl Fn(&mut State, &mut Tx) + 'static>,
    ) -> El {
        let t = p.t;
        let style = theme::body();
        let sets = self.sets.map(|name| {
            let words = format!("{name}=");
            // Every letter of the mono font is 0.6 of its size wide.
            let wide = (words.chars().count() as f32 * 8.4)
                .min(p.wide * 0.6)
                .ceil();
            let el = text(words)
                .font(theme::md().mono())
                .color(if p.done { t.quiet } else { t.text })
                .w(wide)
                .truncate()
                .absolute(16.0, (self.high - 20.0) / 2.0);
            (el, wide)
        });
        let left = 16.0 + sets.as_ref().map_or(0.0, |(_, wide)| *wide);
        let up = (self.high - 22.0) / 2.0;
        let line = if p.open {
            let off = submit.is_none();
            let input = text_input(self.edit, style)
                .key(p.key(self.part))
                .label(self.label)
                .single_line()
                .placeholder(self.place, t.quiet)
                .color(t.text)
                .caret(t.text, t.link.alpha(0.28))
                .no_focus_ring()
                .focus_ring_always()
                .border_sides([0.0, 0.0, 2.0, 0.0], Color::TRANSPARENT)
                .focus_border(t.text)
                .on_edit(at);
            match submit {
                Some(submit) => input.on_submit(submit),
                None => input.disabled(off),
            }
        } else {
            text(self.place)
                .label(self.label)
                .font(style)
                .color(t.quiet)
                .truncate()
        };
        rune::el()
            .w_full()
            .h(self.high)
            .child(line.w_full().h(self.high).py(up).pl(left).pr(16.0))
            .children(sets.map(|(el, _)| el))
    }
}
