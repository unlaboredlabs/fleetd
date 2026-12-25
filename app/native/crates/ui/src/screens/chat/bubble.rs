//! One message: who says it, what it answers, its bubbles and blocks, what stands beside them on hover.

use link::calls::plan::{Ask, feed};
use link::model::{
    Author, Block, Bot, Came, Conn, Held, Image, Mention, Message, Named, Part, Quote, Relay,
};
use rune::{El, PointerPress, Span, Tx, col, rich, row, text};

use super::{ids, markdown};
use super::prose::{self, Ink};
use super::{Look, blocks, picture, reply, rows};
use crate::State;
use crate::face::{self, Mood};
use crate::icons::{self, icon};
use crate::kit::{self, Item, Menu, Selects, item};
use crate::screens::files;
use crate::screens::settings::{self, Page};
use crate::screens::panel::pins;
use crate::theme::{self, QUICK, Theme, Weight, radius};
use crate::words;

/// Who a message is from, as its run opens.
struct Who {
    name: String,
    face: El,
}

pub(super) fn face_of(s: &State, l: &Look, bot: Option<&Bot>, mood: Mood, size: f32) -> El {
    let own = bot.and_then(|b| s.screens.chat.pictures.portrait(b.picture.as_ref(), size));
    if let Some(own) = own {
        return own;
    }
    let look = bot.map_or_else(
        || face::Look::new("", "", ""),
        |b| face::Look::new(&b.id.to_string(), &b.color, &b.shape),
    );
    face::worn(l.t, &look, mood, size).a11y_hidden()
}

fn who(s: &State, m: &Message, l: &Look) -> Who {
    if let Some(p) = &m.person {
        return Who {
            name: p.name.clone(),
            face: {
                let own = s.screens.chat.pictures.portrait(p.picture.as_ref(), 20.0);
                own.unwrap_or_else(|| kit::person(l.t, &p.name, 20.0))
            },
        };
    }
    let bot = s.bots.iter().find(|b| s.open.as_ref() == Some(&b.id));
    if let (Author::Agent, Some(from)) = (&m.author, &m.from) {
        let bot = s.bots.iter().find(|b| b.id == from.bot);
        return Who {
            name: bot.map_or(&from.title, |b| &b.title).clone(),
            face: match bot {
                None => kit::person(l.t, &from.title, 20.0),
                bot => face_of(s, l, bot, Mood::Idle, 20.0),
            },
        };
    }
    if let (Author::Agent, Some(by)) = (&m.author, &m.by) {
        return Who {
            name: by.clone(),
            face: kit::person(l.t, by, 20.0),
        };
    }
    Who {
        name: bot.map_or(String::new(), |b| b.title.clone()),
        face: face_of(s, l, bot, Mood::Idle, 20.0),
    }
}

/// What a screen reader says before a message's words.
fn heard(s: &State, m: &Message, l: &Look) -> String {
    let name = if m.mine { "You".into() } else { who(s, m, l).name };
    format!("{name}, {}", words::clock(m.at, l.h24))
}

pub fn message(s: &State, m: &Message, first: bool, end: bool, l: &Look) -> El {
    let t = l.t;
    let key = super::rows::key(m).to_string();
    let mine = m.mine;
    let mut out = col()
        .w_full()
        .gap(3.0)
        .pt(if first { 16.0 } else { 3.0 })
        .role("article")
        .label(heard(s, m, l));
    out = if mine { out.items_end() } else { out.items_start() };
    if first && !mine {
        let who = who(s, m, l);
        let head = row()
            .max_w(l.wide)
            .items_center()
            .gap(4.0)
            .mb(1.0)
            .child(who.face)
            .child(text(who.name.clone()).font(theme::md().strong()).color(t.text).truncate().min_w(0.0));
        out = out.child(match m.from.as_deref().filter(|_| m.author == Author::Agent) {
            // It was written in another bot's chat, and stands there.
            Some(from) => {
                let (bot, at) = (from.bot.clone(), from.message.clone());
                let says = format!("Open direct message from {}", who.name);
                head.key(format!("source.{key}"))
                    .role("link")
                    .label(says.clone())
                    .help(says)
                    .focusable(true)
                    .cursor(rune::Cursor::Pointer)
                    .child(icon(&icons::MAIL, 13.0, t.quiet))
                    .on_press(move |s: &mut State, _: &mut Tx| s.open_chat(bot.clone(), Some(at.clone())))
            }
            None => head.a11y_hidden(),
        });
    }
    if let Some(q) = &m.reply_to {
        out = out.child(answers(t, q, mine, l.wide));
    }
    let whole;
    let parts = if m.parts.is_empty() {
        whole = [Part {
            text: m.text.clone(),
            ..Part::default()
        }];
        &whole[..]
    } else {
        &m.parts[..]
    };
    let shown = lines(m, l.simple);
    for (n, (i, folded)) in shown.iter().enumerate() {
        let part = &parts[*i];
        let (top, last) = (n == 0 && first, n + 1 == shown.len());
        if let Some(q) = &part.answers {
            out = out.child(answers(t, q, mine, l.wide).mt(if n > 0 { 8.0 } else { 0.0 }));
        }
        let place = Place {
            key: &key,
            part: *i,
            top,
            end: last && end && m.images.is_empty() && m.files.is_empty(),
            last,
            folded: *folded,
        };
        out = out.child(line(s, m, part, &place, l));
    }
    if !m.images.is_empty() {
        out = out.child(picture::strip(s, &m.images.iter().collect::<Vec<_>>(), l, l.wide));
    }
    for f in &m.files {
        out = out.child(files::card(s, t, f, &key, l.still));
    }
    out = out.children(met(s, m, l));
    if m.stopped {
        out = out.child(text("Stopped").font(theme::xs()).color(t.quiet).px(14.0));
    }
    if queued(s, m) || m.failed.is_some() {
        out = out.child(unsent(t, &key, m.failed.as_deref()));
    }
    out
}

/// Under a message: the other bots it went to, or the one whose chat it came from.
fn met(s: &State, m: &Message, l: &Look) -> Option<El> {
    let t = l.t;
    let mut bots = Vec::new();
    match &m.from {
        Some(from) if m.author == Author::Human => {
            bots.push((from.bot.clone(), &from.title, Some(from.message.clone())));
        }
        Some(_) => {}
        None => bots.extend(m.mentions.iter().filter_map(|n| match &n.who {
            Named::Bot(bot) => Some((bot.clone(), &n.name, None)),
            Named::Person(_) => None,
        })),
    }
    if bots.is_empty() {
        return None;
    }
    let says = |words: &str| text(words.to_string()).font(theme::xs()).color(t.quiet);
    let mut out = row().flex_wrap().max_w(l.wide).items_center().gap(4.0).pt(1.0).px(8.0);
    out = out.child(says(if m.from.is_some() { "From" } else { "Sent to" }));
    let last = bots.len() - 1;
    for (i, (bot, title, message)) in bots.into_iter().enumerate() {
        let known = s.bots.iter().find(|b| b.id == bot);
        let title = known.map_or(title, |b| &b.title);
        let link = row()
            .key(format!("met.{}.{i}", super::rows::key(m)))
            .items_center()
            .gap(4.0)
            .px(2.0)
            .radius(radius::XS)
            .hover(t.hover)
            .role("link")
            .label(format!("Open {title}"))
            .focusable(true)
            .cursor(rune::Cursor::Pointer)
            .child(super::names::bot_face(s, l, &bot, 16.0))
            .child(says(title).truncate())
            .on_press(move |s: &mut State, _: &mut Tx| s.open_chat(bot.clone(), message.clone()));
        out = out.child(row().max_w_full().child(link).children((i < last).then(|| says(","))));
    }
    Some(out)
}

struct Place<'a> {
    key: &'a str,
    part: usize,
    top: bool,
    end: bool,
    last: bool,
    /// How many pictures one after the other it stands for.
    folded: usize,
}

fn image(part: &Part) -> Option<&Image> {
    match &part.block {
        Some(Block::Image { image, .. }) => Some(image),
        _ => None,
    }
}

/// Work in progress, which a simple bot's chat leaves out.
fn of_work(part: &Part) -> bool {
    matches!(part.block, Some(Block::Pr { .. } | Block::Agent { .. } | Block::Checklist { .. } | Block::Diff { .. }))
}

/// Nothing of it shows in a simple bot's chat.
pub(super) fn is_bare(m: &Message) -> bool {
    let more = m.failed.is_some() || m.stopped || !(m.images.is_empty() && m.files.is_empty());
    !more && m.parts.iter().any(of_work) && lines(m, true).is_empty()
}

/// The parts of a message that show, by place: the first of a row of pictures stands for all of them, so many.
pub(super) fn lines(m: &Message, simple: bool) -> Vec<(usize, usize)> {
    if m.parts.is_empty() {
        return if m.text.trim().is_empty() { Vec::new() } else { vec![(0, 0)] };
    }
    let mut out: Vec<(usize, usize)> = Vec::new();
    for (i, part) in m.parts.iter().enumerate() {
        let picture = image(part).is_some();
        match out.last_mut() {
            _ if part.block.is_none() && part.text.trim().is_empty() => {}
            _ if simple && of_work(part) => {}
            // One that answers a message of its own starts anew.
            Some((_, n)) if *n > 0 && picture && part.answers.is_none() => *n += 1,
            _ => out.push((i, usize::from(picture))),
        }
    }
    out
}

/// A bubble or a block with what stands beside it.
fn line(s: &State, m: &Message, part: &Part, p: &Place, l: &Look) -> El {
    let t = l.t;
    let mine = m.mine;
    let wide = part.block.as_ref().is_some_and(blocks::is_wide);
    let most = if l.wide < 480.0 { l.wide } else { (l.wide * 0.86).floor() };
    let body = match &part.block {
        Some(_) if p.folded > 1 => {
            let run: Vec<&Image> = m.parts[p.part..].iter().filter_map(image).take(p.folded).collect();
            picture::strip(s, &run, l, most)
        }
        Some(block) => {
            let drawn = blocks::block(s, block, part, &format!("{}.{}", p.key, p.part), Some(m), l);
            if wide { drawn.w(l.wide) } else { drawn.max_w(most) }
        }
        None => bubble(s, m, part, p, most, l),
    };
    let (_, quote) = about(m, p.part);
    let key = super::keys::name(p.key, p.part);
    let items = menu_of(m, p.part);
    let body = super::ringed(s, t, p.key, body)
        .key(key.clone())
        .label(quote.as_ref().map_or("On its way".into(), |q| q.text.clone()))
        .focusable(true)
        .tab_index(-1)
        .focus_ring(2.0, 2.0, t.focus)
        .on_secondary_press(move |s: &mut State, at: PointerPress, _: &mut Tx| {
            s.menu = Some(Menu::at(at, "Message", items.clone()));
        });
    // Beside a wide block there is no room; its menu holds the same.
    if wide {
        return body;
    }
    let time = text(words::clock(m.at, l.h24))
        .font(theme::xs().features("'tnum' 1"))
        .color(t.quiet)
        .nowrap();
    let beside_key = format!("{key}.line");
    let mut aside = row()
        .items_center()
        .gap(4.0)
        .h(34.0)
        .group_opacity(0.0, 1.0)
        .group_focus_within(beside_key.clone())
        .hover_motion(QUICK, QUICK);
    let answer = quote.map(|quote| {
        plain_icon(t, &format!("{key}.reply"), &icons::REPLY, "Reply")
            .on_press(move |s: &mut State, tx: &mut Tx| reply(s, quote.clone(), tx))
    });
    aside = if mine {
        aside.child(time.a11y_hidden()).children(answer)
    } else {
        aside.children(answer).child(time.a11y_hidden())
    };
    let mark = receipt(m, p, l).filter(|_| !queued(s, m));
    let stamp = (!mine && p.last && m.took > 0 && !l.simple).then(|| {
        row().h(34.0).items_center().absolute(0.0, 0.0).child(
            text(format!("Worked for {}", span(m.took)))
                .font(theme::xs())
                .color(t.faint)
                .nowrap()
                .group_opacity(1.0, 0.0)
                .hover_motion(QUICK, QUICK),
        )
    });
    let beside = row().children(stamp).child(aside);
    // The bubble gives way to what stands beside it.
    let body = body.shrink().min_w(0.0);
    let line = row().key(beside_key).items_end().max_w(most).hover_group();
    if mine {
        line.child(beside.mr(4.0)).children(mark).child(body)
    } else {
        line.child(body).child(beside.ml(8.0))
    }
}

/// The small round button of a line's own: the arrow keys reach it, Tab passes it by.
pub(crate) fn plain_icon(t: &Theme, key: &str, glyph: &'static rune::Icon, label: &str) -> El {
    row()
        .center()
        .size(28.0, 28.0)
        .radius(radius::SM)
        .hover(t.hover)
        .hover_motion(QUICK, QUICK)
        .key(key.to_string())
        .role("button")
        .label(label.to_string())
        .help(label.to_string())
        .help_above()
        .focusable(true)
        .tab_index(-1)
        .child(icon(glyph, 14.0, t.quiet))
}

/// Beside what you sent: that it goes, or how the bot has it. An older one says only what is out of the ordinary.
fn receipt(m: &Message, p: &Place, l: &Look) -> Option<El> {
    let t = l.t;
    if !m.mine || m.failed.is_some() || !p.end {
        return None;
    }
    let mut says = went(m, l.sent).unwrap_or_default();
    if let Some(client) = &m.client {
        says += if says.is_empty() { "From " } else { " · from " };
        says += client;
    }
    if says.is_empty() {
        return None;
    }
    let color = if m.seq == 0 { t.faint } else { t.quiet };
    Some(
        row()
            .key("receipt")
            .center()
            .size(16.0, 16.0)
            .mr(4.0)
            .mb(12.0)
            .help(says.clone())
            .label(says)
            .child(icon(&icons::CHECK, 12.0, color)),
    )
}

/// Written while there is no connection: it goes by itself, and can be taken back until then.
pub(super) fn queued(s: &State, m: &Message) -> bool {
    m.seq == 0 && m.failed.is_none() && m.client_id.is_some() && matches!(s.conn, Conn::Offline { .. })
}

fn went(m: &Message, last: bool) -> Option<String> {
    let says = match m.came {
        _ if m.seq == 0 => "Sending…",
        Came::Now => "Delivered; the bot stopped its step to read this",
        _ if !last => return None,
        Came::Turn => "Delivered",
        Came::Step => "Delivered; the bot reads it at its next step",
        Came::Queued => match (&m.payer, &m.waits) {
            (Some(why), _) => return Some(why.clone()),
            (_, Some(machine)) => {
                return Some(format!("Sent; it waits for {machine} to come back online"));
            }
            _ => "Sent; the bot takes it when it’s free",
        },
        Came::Unsaid => "Sent",
    };
    Some(says.into())
}

fn bubble(s: &State, m: &Message, part: &Part, p: &Place, most: f32, l: &Look) -> El {
    let t = l.t;
    if let Some(size) = only_emoji(&part.text) {
        return row().py(2.0).child(
            text(part.text.trim().to_string())
                .font(rune::TextStyle::new(size, 400.0).lh(size * 1.25))
                .color(t.text)
                .selects(t),
        );
    }
    let flips = &s.screens.chat.flips;
    let me = |n: &Mention| n.who == Named::Person(s.me.id.clone());
    let hailed = !m.mine && m.mentions.iter().any(me);
    let (ink, fill) = if m.mine {
        (Ink::mine(t, flips), t.accent_deep)
    } else if hailed {
        (Ink::page(t, flips), theme::toward(t.bubble, t.text, 0.04))
    } else {
        (Ink::page(t, flips), t.bubble)
    };
    let (big, small) = (radius::BUBBLE, radius::RUN);
    let top = if p.top { big } else { small };
    let foot = if p.end { big } else { small };
    let corners = if m.mine {
        [big, top, foot, big]
    } else {
        [top, big, big, foot]
    };
    let said = if l.simple { markdown::read } else { markdown::said };
    let mut read = if m.mine { said(&part.text) } else { said(&files::marked(&part.text)) };
    markdown::named(&mut read, &m.mentions, &s.me.id);
    markdown::picked(&mut read, &m.text, &m.chips);
    ids::name(s, &mut read);
    let id = format!("{}.{}", p.key, p.part);
    let reports = if m.mine { None } else { files::cards(s, t, &part.text, &id) };
    let out = col().max_w(most).px(14.0).py(9.0).corners(corners).fill(fill);
    let out = if hailed { out.border(1.0, t.text.alpha(0.15)) } else { out };
    out
        .child(prose::blocks(ink, &format!("{id}."), &read, theme::body()))
        .children(reports)
}

/// One to three emoji by themselves are drawn large.
fn only_emoji(words: &str) -> Option<f32> {
    let words = words.trim();
    if words.is_empty() || words.len() > 100 {
        return None;
    }
    let mut count = 0;
    let mut joined = false;
    for c in words.chars() {
        match u32::from(c) {
            0x200d => joined = true,
            0xfe0f | 0x20e3 | 0x1f3fb..=0x1f3ff | 0xe0020..=0xe007f => {}
            0x1f1e6..=0x1f1ff => count += 1,
            0x1f000..=0x1faff | 0x2600..=0x27bf | 0x2b00..=0x2bff | 0x2300..=0x23ff => {
                count += if joined { 0 } else { 2 };
                joined = false;
            }
            _ if c.is_whitespace() => {}
            _ => return None,
        }
    }
    (count > 0 && count <= 6).then_some(32.0)
}

/// What a message answers, over it: a line of its words.
fn answers(t: &Theme, q: &Quote, mine: bool, wide: f32) -> El {
    let words = row()
        .gap(4.0)
        .children(q.by.as_ref().map(|by| {
            text(by.clone())
                .font(rune::TextStyle::new(12.0, 500.0).lh(16.0))
                .color(t.quiet)
                .nowrap()
        }))
        .child(
            text(q.text.replace('\n', " "))
                .font(rune::TextStyle::new(12.0, 400.0).lh(16.0))
                .color(t.quiet)
                .truncate()
                .min_w(0.0),
        );
    let id = q.id.clone();
    let line = words
        .max_w((wide * 0.76).floor())
        .cursor(rune::Cursor::Pointer)
        .role("button")
        .label(format!("In answer to: {}", q.text))
        .on_press(move |s: &mut State, tx: &mut Tx| super::show(s, &id, tx));
    if mine {
        line.pr(8.0).mr(8.0).border_sides([0.0, 2.0, 0.0, 0.0], t.border)
    } else {
        line.pl(8.0).border_sides([0.0, 0.0, 0.0, 2.0], t.border)
    }
}

/// Under one that isn't on its way: why, and what can be done.
fn unsent(t: &'static Theme, key: &str, why: Option<&str>) -> El {
    let act = |label: &'static str, name: &str, run: fn(&mut State, &str, &mut Tx)| {
        let id = key.to_string();
        rich(label, vec![Span::new(0, label.len()).underline(t.text)])
            .font(theme::xs())
            .color(t.text)
            .role("button")
            .focusable(true)
            .cursor(rune::Cursor::Pointer)
            .key(format!("{name}.{key}"))
            .on_press(move |s: &mut State, tx: &mut Tx| run(s, &id, tx))
    };
    row()
        .items_center()
        .gap(8.0)
        .child(
            text(why.map_or("Queued; sends when the connection is back".into(), |why| format!("Not sent: {why}")))
                .font(theme::xs())
                .color(if why.is_some() { t.danger } else { t.quiet })
                .wrap()
                .shrink(),
        )
        .children(why.map(|_| act("Try again", "again", super::again)))
        .child(act("Edit", "edit", super::take_back))
        .child(act("Dismiss", "dismiss", |s, key, _| {
            super::give_up(s, key);
        }))
}

/// What a bubble's menu copies and answers. What isn't on the hub yet can't be answered.
pub(super) fn about(m: &Message, part: usize) -> (String, Option<Quote>) {
    // A text between bots is drawn as one.
    let part_of = m.parts.get(part).filter(|_| m.relay.is_none());
    let words = part_of.map_or(m.text.as_str(), |p| p.text.as_str()).trim();
    let quote = Quote {
        id: m.id.clone(),
        part: part as u32,
        text: excerpt(words),
        by: None,
    };
    (words.to_string(), (m.seq != 0).then_some(quote))
}

/// A bubble's menu. What two bots wrote each other isn't for the person to answer.
pub(super) fn menu_of(m: &Message, part: usize) -> impl Fn(&State) -> Vec<Item> + Clone + 'static {
    let ((words, quote), answers) = (about(m, part), m.relay.is_none());
    move |s| menu(s, &words, quote.as_ref(), answers)
}

fn menu(s: &State, words: &str, quote: Option<&Quote>, answers: bool) -> Vec<Item> {
    let mut items = Vec::new();
    if !words.is_empty() {
        let (plain, source) = (plain(words), words.to_string());
        items.push(
            item("Copy text", move |_, tx| tx.copy(plain.clone()))
                .icon(&icons::COPY)
                .into(),
        );
        items.push(item("Copy as Markdown", move |_, tx| tx.copy(source.clone())).into());
    }
    if let Some(quote) = quote.cloned() {
        if answers {
            if !items.is_empty() {
                items.push(Item::Line);
            }
            let answer = quote.clone();
            items.push(
                item("Reply", move |s, tx| reply(s, answer.clone(), tx))
                    .icon(&icons::REPLY)
                    .into(),
            );
        }
        let pinned = s.open.as_ref().and_then(|bot| pins::is(s, bot, &quote.id));
        if let Some(pinned) = pinned {
            let (says, glyph) = if pinned { ("Unpin", &icons::PIN_OFF) } else { ("Pin", &icons::PIN) };
            let set = move |s: &mut State, _: &mut Tx| {
                if let Some(bot) = &s.open {
                    pins::set(s, bot, &quote.id, !pinned);
                }
            };
            if !items.is_empty() {
                items.push(Item::Line);
            }
            items.push(item(says, set).icon(glyph).into());
        }
    }
    items
}

/// The words as they read, without their Markdown.
pub(crate) fn plain(words: &str) -> String {
    use markdown::Block;
    fn put(out: &mut String, blocks: &[Block], lead: &str) {
        for (i, b) in blocks.iter().enumerate() {
            if i > 0 && lead.is_empty() {
                out.push('\n');
            }
            match b {
                Block::Para(w) | Block::Head(w) => *out += &format!("{}\n", w.text),
                Block::Code { code, .. } => *out += &format!("{code}\n"),
                Block::Quote(inner) => put(out, inner, lead),
                Block::Rule => out.push('\n'),
                Block::List { from, items } => {
                    for (n, item) in items.iter().enumerate() {
                        let mark = from.map_or("•".into(), |f| format!("{}.", f + n as u64));
                        *out += &format!("{lead}{mark} ");
                        put(out, &item.blocks, &format!("{lead}  "));
                    }
                }
                Block::Table { head, rows, .. } => {
                    for line in std::iter::once(head).chain(rows) {
                        let cells: Vec<_> = line.iter().map(|w| w.text.as_str()).collect();
                        *out += &format!("{}\n", cells.join("\t"));
                    }
                }
            }
        }
    }
    let mut out = String::new();
    put(&mut out, &markdown::read(words), "");
    out.trim_end().to_string()
}

/// The first words of a bubble, for the one that answers it.
fn excerpt(words: &str) -> String {
    let line = plain(words);
    let line = line.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
    let mut out: String = line.chars().take(140).collect();
    if out.len() < line.len() {
        out.push('…');
    }
    out
}

/// "4s", "3m 20s", "1h 5m".
pub(super) fn span(ms: i64) -> String {
    let s = (ms + 500) / 1000;
    match (s / 3600, s / 60 % 60, s % 60) {
        (0, 0, s) => format!("{}s", s.max(1)),
        (0, m, 0) => format!("{m}m"),
        (0, m, s) => format!("{m}m {s}s"),
        (h, 0, _) => format!("{h}h"),
        (h, m, _) => format!("{h}h {m}m"),
    }
}

/// Texts between two bots' leads: one quiet line, its words under it once pressed.
pub fn relays(s: &State, all: &[Message], first: bool, l: &Look) -> El {
    let t = l.t;
    let m = &all[0];
    let name = m.by.clone().unwrap_or_default();
    let bot = s.bots.iter().find(|b| b.title == name);
    let says = match (all.len(), m.relay) {
        (1, Some(Relay::To)) => "Message to".into(),
        (1, _) => "Message from".into(),
        (n, _) => format!("{n} messages with"),
    };
    let key = super::rows::key(m).to_string();
    let open = s.screens.chat.flips.contains(&key);
    let mut label = row()
        .items_center()
        .gap(4.0)
        .px(10.0)
        .py(3.0)
        .radius(radius::SM)
        .hover(t.hover)
        .hover_motion(QUICK, QUICK)
        .role("button")
        .focusable(true)
        .tab_index(-1)
        .focus_ring(2.0, 1.0, t.focus)
        .expanded(open)
        .label(format!("{says} {name}"))
        .key(format!("relay.{key}"));
    if let [one] = all {
        let items = menu_of(one, 0);
        label = label.on_secondary_press(move |s: &mut State, at: PointerPress, _: &mut Tx| {
            s.menu = Some(Menu::at(at, "Message", items.clone()));
        });
    }
    let ink = if open { t.text } else { t.quiet };
    let quiet = |words: String| text(words).font(theme::xs().medium()).color(ink).group_color(t.text).nowrap();
    label = label
        .child(quiet(says))
        .child(face_of(s, l, bot, Mood::Idle, 16.0))
        .child(quiet(name))
        .on_press(move |s: &mut State, _: &mut Tx| s.screens.chat.flip(&key));
    let body = open.then(|| {
        let mut list = col().w_full().max_w(560.0).mt(6.0).gap(6.0);
        for m in all {
            let mut read = markdown::said(&m.text);
            ids::name(s, &mut read);
            let head = if m.relay == Some(Relay::To) { "Sent" } else { "Received" };
            let head = format!("{head} {}", words::clock(m.at, l.h24));
            let (key, items) = (rows::key(m), menu_of(m, 0));
            let ink = Ink::page(t, &s.screens.chat.flips);
            list = list.child(super::ringed(
                s,
                t,
                key,
                col()
                    .key(super::keys::name(key, 0))
                    .label(format!("{head}: {}", excerpt(&m.text)))
                    .focusable(true)
                    .tab_index(-1)
                    .focus_ring(2.0, 2.0, t.focus)
                    .on_secondary_press(move |s: &mut State, at: PointerPress, _: &mut Tx| {
                        s.menu = Some(Menu::at(at, "Message", items.clone()));
                    })
                    .w_full()
                    .px(14.0)
                    .py(10.0)
                    .gap(4.0)
                    .radius(radius::MD)
                    .fill(t.hover)
                    .child(text(head).font(theme::xs()).color(t.faint))
                    .child(prose::blocks(ink, &format!("{key}.0."), &read, theme::md())),
            ));
        }
        list
    });
    col()
        .w_full()
        .items_center()
        .pt(if first { 16.0 } else { 2.0 })
        .child(label)
        .children(body)
}

/// A line for the bot's memory that waits for an admin, folded: pressed, its words and what can be done about it.
fn held(s: &State, m: &Message, held: &Held, l: &Look) -> El {
    let t = l.t;
    let key = rows::key(m).to_string();
    let open = s.screens.chat.flips.contains(&key);
    let flip = key.clone();
    let label = row()
        .items_center()
        .gap(6.0)
        .px(10.0)
        .py(3.0)
        .radius(radius::SM)
        .hover(t.hover)
        .hover_motion(QUICK, QUICK)
        .role("button")
        .focusable(true)
        .tab_index(-1)
        .focus_ring(2.0, 1.0, t.focus)
        .expanded(open)
        .label("Waiting for an admin's OK")
        .key(format!("held.{key}"))
        .child(
            text("Waiting for an admin's OK")
                .font(theme::xs().medium())
                .color(if open { t.text } else { t.quiet })
                .group_color(t.text)
                .nowrap(),
        )
        .child(
            text(words::clock(m.at, l.h24))
                .font(theme::xs().features("'tnum' 1"))
                .color(t.faint)
                .nowrap(),
        )
        .on_press(move |s: &mut State, _: &mut Tx| s.screens.chat.flip(&flip));
    let act = |name: &str, says: &'static str, run: fn(&mut State, String, &mut Tx)| {
        let id = m.id.clone();
        row()
            .key(format!("held.{name}.{key}"))
            .role("button")
            .label(format!("{says} “{}”", held.text))
            .focusable(true)
            .tab_index(-1)
            .cursor(rune::Cursor::Pointer)
            .child(text(says).font(theme::sm()).color(t.link))
            .on_press(move |s: &mut State, tx: &mut Tx| run(s, id.clone(), tx))
    };
    let body = open.then(|| {
        let says = |words: &str, color, style| {
            let mut read = markdown::said(words);
            ids::name(s, &mut read);
            let ink = Ink { text: color, ..Ink::page(t, &s.screens.chat.flips) };
            prose::blocks(ink, &format!("{key}."), &read, style)
        };
        col()
            .max_w(560.0)
            .mt(6.0)
            .px(14.0)
            .py(10.0)
            .gap(6.0)
            .radius(radius::MD)
            .fill(t.hover)
            .child(says(&held.text, t.text, theme::md()))
            .children(held.why.as_ref().map(|why| says(&format!("Why: {why}"), t.quiet, theme::sm())))
            .child(
                row()
                    .gap(8.0)
                    .child(act("review", "Review", |s, _, tx| {
                        if let Some(bot) = s.open.clone() {
                            settings::open_bot(s, bot, Page::BotMemory);
                            settings::show_at(s, Page::BotMemory, "memory-held", tx);
                        }
                    }))
                    .child(act("undo", "Undo", |s, id, _| {
                        if let Some(bot) = s.open.clone() {
                            let undo = feed::Undo { id, of: feed::Undoes::Memory };
                            s.send(Ask::Undo(bot, undo, None).into());
                        }
                    })),
            )
    });
    col().w_full().items_center().pt(16.0).child(label).children(body)
}

/// A line of the hub's own, centred and quiet.
pub fn event(s: &State, m: &Message, l: &Look) -> El {
    if let Some(it) = &m.held {
        return held(s, m, it, l);
    }
    let t = l.t;
    let mut read = markdown::said(m.text.trim());
    ids::name(s, &mut read);
    let ink = Ink { text: t.quiet, ..Ink::page(t, &s.screens.chat.flips) };
    let style = rune::TextStyle::new(12.0, 400.0).lh(18.0);
    row()
        .w_full()
        .pt(16.0)
        .justify_center()
        .gap(8.0)
        .child(col().max_w(480.0).child(prose::blocks(ink, &format!("{}.", rows::key(m)), &read, style)))
        .child(
            text(crate::words::clock(m.at, l.h24))
                .font(rune::TextStyle::new(12.0, 400.0).lh(18.0).features("'tnum' 1"))
                .color(t.faint)
                .nowrap(),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pictures_one_after_the_other_are_one_line() {
        let picture = || Part {
            block: Some(Block::Image { image: Image::default(), caption: String::new() }),
            ..Part::default()
        };
        let says = |text: &str| Part { text: text.into(), ..Part::default() };
        let answer = Part { answers: Some(Quote::default()), ..picture() };
        let parts = vec![says("two"), picture(), says(" "), picture(), says("one"), picture(), answer, picture()];
        let m = Message { parts, ..Message::default() };
        assert_eq!(lines(&m, false), [(0, 0), (1, 2), (4, 0), (5, 1), (6, 2)]);
    }

    #[test]
    fn a_message_says_how_far_it_is_and_only_the_last_says_when_the_bot_reads_it() {
        let m = |came, seq| Message { came, seq, mine: true, ..Message::default() };
        assert_eq!(went(&m(Came::Unsaid, 0), true).as_deref(), Some("Sending…"));
        assert_eq!(went(&m(Came::Step, 4), true).as_deref(), Some("Delivered; the bot reads it at its next step"));
        assert_eq!(went(&m(Came::Step, 4), false), None);
        assert!(went(&m(Came::Now, 4), false).is_some_and(|s| s.starts_with("Delivered; the bot stopped")));
        let asleep = Message { waits: Some("devbox".into()), ..m(Came::Queued, 4) };
        assert_eq!(went(&asleep, true).as_deref(), Some("Sent; it waits for devbox to come back online"));
    }

    #[test]
    fn a_simple_bots_chat_leaves_out_its_work() {
        let list = Block::Checklist { title: String::new(), items: Vec::new() };
        let list = Part { block: Some(list), ..Part::default() };
        let says = Part { text: "Booked".into(), ..Part::default() };
        let of = |parts: Vec<Part>| Message { parts, ..Message::default() };
        let both = of(vec![list.clone(), says]);
        assert_eq!((lines(&both, false), lines(&both, true)), (vec![(0, 0), (1, 0)], vec![(1, 0)]));
        assert!(!is_bare(&both) && is_bare(&of(vec![list])) && !is_bare(&of(Vec::new())));
    }
}
