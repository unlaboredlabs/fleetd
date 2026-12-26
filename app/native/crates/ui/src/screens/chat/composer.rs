//! Where you write: a glass box that grows with the words, what goes with them on rows over it.

use std::path::PathBuf;

use link::model::{Author, Bot, Command, Message, Quote, Say, Upload};
use rune::{ClipboardContent, Cx, El, Key, KeyEvent, ScrollSpec, SurfaceFit, TextEdit, Tx, col, el, row, text, text_input};

use super::{Held, Look, PAD, With, blocks, latest, names, slash, waiting};
use crate::State;
use crate::icons::{self, icon};
use crate::kit::{chosen, icon_button};
use crate::screens::panel;
use crate::theme::{self, QUICK, Theme, radius};

pub const FIELD: &str = "composer";
/// Longer than this, pasted words go as a file.
const PASTE: usize = 20_000;
/// The hub takes no larger one.
const LARGEST: u64 = 25 * 1024 * 1024;

pub(super) fn with(s: &mut State) -> Option<&mut With> {
    let bot = s.open.clone()?;
    Some(s.screens.chat.with.entry(bot).or_default())
}

/// The draft as it now stands, for whoever keeps it.
pub(super) fn typed(s: &mut State) {
    let Some(bot) = s.open.clone() else { return };
    let words = s.screens.chat.edit.text.to_string();
    let mentions = names::mentions(&s.screens.chat.edit);
    let chips = slash::chips(&s.screens.chat.edit);
    names::moved(s);
    let was = s.drafts.get(&bot).map_or(0, String::len);
    slash::typed(s, was);
    if words.is_empty() {
        s.drafts.remove(&bot);
    } else {
        s.drafts.insert(bot, words);
    }
    if let Some(with) = with(s) {
        with.error = None;
        with.mentions = mentions;
        with.chips = chips;
    }
}

pub(super) fn send(s: &mut State, tx: &mut Tx) {
    post(s, false, tx);
}

fn post(s: &mut State, now: bool, tx: &mut Tx) {
    let written = &s.screens.chat.edit.text;
    let (words, before) = (written.trim().to_string(), written.len() - written.trim_start().len());
    let Some(with) = with(s) else { return };
    if words.is_empty() && with.files.is_empty() {
        return;
    }
    let With { reply, files, mentions, mut chips, .. } = std::mem::take(with);
    for chip in &mut chips {
        chip.at = chip.at.start - before..chip.at.end - before;
    }
    let files = files.into_iter().map(|f| f.file).collect();
    let skills = names::skills(&s.screens.chat.names, &words);
    put(s, TextEdit::new(""));
    typed(s);
    go(s, Say { text: words, reply_to: reply, files, mentions, chips, skills, now }, tx);
}

/// Other words in the box. A text that says it isn't being written in takes the focus from its field.
pub(super) fn put(s: &mut State, words: TextEdit) {
    let edit = &mut s.screens.chat.edit;
    let focused = edit.focused;
    *edit = words;
    edit.focused = focused;
}

/// Sends, and shows it at once in the conversation, as on its way.
pub(super) fn go(s: &mut State, say: Say, tx: &mut Tx) {
    let Some(bot) = s.open.clone() else { return };
    let chat = &mut s.screens.chat;
    chat.sent += 1;
    let now = s.shell.now.unwrap_or_else(crate::now);
    let client_id = format!("native-{now:x}-{}", chat.sent);
    chat.new = None;
    if !say.files.is_empty() {
        chat.outbox.insert(client_id.clone(), say.files.clone());
    }
    let message = Message {
        id: client_id.clone(),
        author: Author::Human,
        mine: true,
        text: say.text.clone(),
        at: now,
        reply_to: say.reply_to.clone(),
        mentions: say.mentions.clone(),
        chips: say.chips.clone(),
        files: say
            .files
            .iter()
            .map(|f| link::model::File {
                attachment: String::new(),
                name: f.name.clone(),
                bytes: f.bytes.len() as u64,
                mime: f.mime.clone(),
            })
            .collect(),
        client_id: Some(client_id.clone()),
        ..Message::default()
    };
    s.put(message);
    super::refresh(s);
    // An answer to something further up leaves you there; the capsule says that it went.
    let chat = &mut s.screens.chat;
    if chat.away && say.reply_to.is_some() {
        chat.went = true;
    } else {
        tx.scroll_to_bottom(format!("{}.{bot}", super::LIST));
    }
    s.send(Command::Send {
        bot,
        client_id,
        say,
    });
}

/// Files dropped, pasted or picked: read whole, one too large said.
pub(super) fn read(s: &mut State, paths: &[PathBuf]) {
    let mut files = Vec::new();
    let mut error = None;
    for path in paths {
        let name = path
            .file_name()
            .map_or_else(String::new, |n| n.to_string_lossy().into_owned());
        let size = std::fs::metadata(path);
        match size {
            Ok(m) if m.is_dir() => error = Some(format!("{name} is a folder. Attach its files.")),
            Ok(m) if m.len() > LARGEST => {
                error = Some(format!("{name} is larger than 25 MB. Attach a smaller one."));
            }
            _ => match std::fs::read(path) {
                Ok(bytes) => match link::files::mime(&name, &bytes) {
                    Some(mime) => files.push(Upload {
                        mime: mime.into(),
                        name,
                        bytes,
                    }),
                    None => {
                        error = Some(format!("{name} can't be sent. A bot takes {}.", link::files::TAKES));
                    }
                },
                Err(_) => error = Some(format!("{name} can't be read. Check that it is still there.")),
            },
        }
    }
    hold(s, files);
    if let Some(with) = with(s) {
        with.error = error;
    }
}

/// They go with the next message. A picture shows itself meanwhile.
pub(super) fn hold(s: &mut State, files: Vec<Upload>) {
    let seen = |f: &Upload| f.mime.starts_with("image/").then(|| s.screens.chat.pictures.small(&f.bytes));
    let files: Vec<Held> = files.into_iter().map(|file| Held { picture: seen(&file), file }).collect();
    if let Some(with) = with(s) {
        with.files.extend(files);
    }
}

fn paste(s: &mut State, held: &ClipboardContent, _: &mut Tx) -> bool {
    if !held.files().is_empty() {
        let paths = held.files().to_vec();
        read(s, &paths);
        return true;
    }
    let count = |s: &mut State| with(s).map_or(0, |w| w.files.len()) + 1;
    if let Some(image) = held.image() {
        let file = Upload {
            name: format!("pasted-{}.png", count(s)),
            mime: "image/png".into(),
            bytes: image.png().to_vec(),
        };
        hold(s, vec![file]);
        return true;
    }
    if held.text().len() > PASTE {
        let file = Upload {
            name: format!("pasted-{}.txt", count(s)),
            mime: "text/plain".into(),
            bytes: held.text().as_bytes().to_vec(),
        };
        hold(s, vec![file]);
        return true;
    }
    false
}

pub(crate) fn pick(_: &mut State, tx: &mut Tx) {
    tx.open_files(rune::FileDialogOptions::default(), |s: &mut State, got, tx| {
        if let Some(paths) = chosen(s, got) {
            read(s, &paths);
            tx.focus(FIELD, false);
        }
    });
}

/// A picture that goes with the message: a square of it, as in today's app.
fn thumb(t: &Theme, name: &str, picture: &rune::Image) -> El {
    let el = row().size(48.0, 48.0).clip_rounded(radius::SM).border(1.0, t.hairline).fill(t.hover);
    let el = el.role("img").label(name.to_string());
    if picture.is_ready() { el.pixels_fit(picture.pixels(), SurfaceFit::Fill) } else { el }
}

/// What floats over the conversation's end: the band with its capsules, then the box.
pub(super) fn dock(s: &State, cx: &mut Cx<State>, bot: &Bot, l: &Look) -> El {
    let t = l.t;
    let shade = el()
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .inert()
        .gradient(t.bg.alpha(0.0), t.bg);
    let live = crate::screens::sessions::live(s, cx);
    let waiting = waiting::pill(s, cx, l);
    let agents = if bot.simple { None } else { panel::pill(s, cx, l.wide, waiting.is_some()) };
    let band = row()
        .key(panel::BAND)
        .w_full()
        .h(36.0)
        .items_center()
        .justify_center()
        .gap(8.0)
        .pb(8.0)
        .children(agents)
        .children(live)
        .children(waiting)
        .children(latest(s, t));
    col()
        .key(super::DOCK)
        .pin(Some(0.0), None, Some(0.0), Some(0.0))
        .items_center()
        .pb(PAD)
        .child(shade)
        .child(
            col()
                .w(l.wide)
                .child(band)
                .children(slash::list(s, cx, l, l.wide).or_else(|| names::list(s, cx, l, l.wide)))
                .child(field(s, cx, bot, l)),
        )
}

fn field(s: &State, cx: &mut Cx<State>, bot: &Bot, l: &Look) -> El {
    let t = l.t;
    let chat = &s.screens.chat;
    let with = chat.with.get(&bot.id);
    let ready = !chat.edit.text.trim().is_empty() || with.is_some_and(|w| !w.files.is_empty());
    let style = rune::TextStyle::new(15.0, 400.0).lh(20.0);
    let to = format!("Message {}", bot.title);
    let held = matches!(chat.beside.step, Some(super::turn::Step::Failed { .. }));
    let says = match bot.working && chat.own && !held {
        true => format!("{to}. It reads this at its next step."),
        false => to.clone(),
    };
    let line = text_input(&chat.edit, style)
        .key(FIELD)
        .label(to)
        .placeholder(says, t.faint)
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .dir_by_paragraph()
        .spellcheck(true)
        .w_full()
        .min_h(32.0)
        // Its own, so that a press beside the words is in the field.
        .px(4.0)
        .py(6.0)
        .on_edit(|s: &mut State| &mut s.screens.chat.edit)
        .on_input_change(|s: &mut State, tx: &mut Tx| {
            crate::face::hold(tx.clock());
            typed(s);
        })
        .on_submit(send)
        .on_input_paste(paste)
        .pill_style(move |_| names::chip(t))
        .on_input_selection(|s: &mut State, _: &mut Tx| {
            names::moved(s);
            // The caret of typed words: `typed` is told of those.
            let bot = s.open.as_ref().and_then(|bot| s.drafts.get(bot));
            if bot.map_or("", String::as_str) == s.screens.chat.edit.text {
                slash::moved(s);
            }
        })
        .on_input_key(|s: &mut State, e: &KeyEvent, tx: &mut Tx| {
            if slash::key(s, e, tx) || names::key(s, e, tx) {
                return true;
            }
            if e.key == Key::Enter && (e.mods.cmd || e.mods.ctrl) && !e.mods.shift && !e.mods.alt {
                let works = s.bots.iter().any(|b| s.open.as_ref() == Some(&b.id) && b.working);
                post(s, works, tx);
                return true;
            }
            let reply = with_reply(s);
            if e.key == Key::Escape && reply {
                if let Some(with) = self::with(s) {
                    with.reply = None;
                }
                return true;
            }
            // Up in an empty box brings back the last thing you sent.
            let plain = !(e.mods.shift || e.mods.alt || e.mods.cmd || e.mods.ctrl);
            if e.key == Key::Up && plain && s.screens.chat.edit.text.is_empty() {
                let mut mine = s.messages.iter().rev().filter(|m| m.mine);
                if let Some(m) = mine.find(|m| !m.text.trim().is_empty()) {
                    let words = names::edit(&m.text, &m.mentions, &m.chips);
                    put(s, words);
                    typed(s);
                    return true;
                }
            }
            false
        });
    // A field with a greatest height of its own draws its further lines over what is below: a box that scrolls holds it.
    let line = col()
        .key("composer.lines")
        .w_full()
        .shrink()
        .max_h(252.0)
        .scroll(ScrollSpec::default())
        .child(slash::tell(s, names::tell(s, line)));
    let attach = icon_button(cx, "attach", &icons::PAPERCLIP, "Attach a file", 32.0, pick)
        .radius(radius::SM)
        .help("Attach a file")
        .help_above();
    // Only on a turn that answers me: the bot's own turns (an agent's news) end by themselves, and stop from its menu.
    let away = !super::live(s);
    let and = if bot.simple { "" } else { " and its agents" };
    let note = |words: String, color| text(words).font(theme::xs()).color(color).wrap().px(8.0).pt(2.0).role("status");
    let said = match with.and_then(|w| w.error.as_ref()).or(chat.unstopped.as_ref()) {
        Some(why) => Some(note(why.clone(), t.danger)),
        None if chat.stopping => Some(note(format!("Stopping {}{and}…", bot.title), t.quiet)),
        None if (chat.own || chat.parked) && away => {
            let says = format!("Offline: stop {}{and} once the workspace is back.", bot.title);
            Some(note(says, t.quiet))
        }
        None => None,
    };
    let stop = (chat.own || chat.parked).then(|| {
        let says = match chat.stopping {
            true => format!("Stopping {}{and}…", bot.title),
            false => format!("Stop {}{and}", bot.title),
        };
        icon_button(cx, "stop", &icons::SQUARE, says.clone(), 32.0, |s: &mut State, _: &mut Tx| super::stop(s))
            .border(1.0, t.hairline)
            .disabled(chat.stopping || away)
            .opacity(if chat.stopping || away { 0.5 } else { 1.0 })
            .help(says)
            .help_above()
    });
    let mut box_ = col()
        .w_full()
        .padding(6.0)
        .gap(4.0)
        .radius(radius::COMPOSER)
        .fill(t.raised)
        .border(1.0, t.text.alpha(0.13))
        .child(el().key(names::OVER).pin(Some(8.0), Some(0.0), Some(8.0), None).h(0.0).inert());
    box_ = box_.children(said);
    if let Some(with) = with {
        box_ = box_.children(with.reply.as_ref().map(|q| answering(t, q)));
        if !with.files.is_empty() {
            let chips = with.files.iter().enumerate().map(|(i, f)| {
                let (f, shown) = (&f.file, f.picture.as_ref());
                let more = row()
                    .key(format!("unattach.{i}"))
                    .center()
                    .size(16.0, 16.0)
                    .radius(radius::XS)
                    .hover(t.hover)
                    .role("button")
                    .label(format!("Remove {}", f.name))
                    .focusable(true)
                    .on_press(move |s: &mut State, _: &mut Tx| {
                        if let Some(with) = self::with(s)
                            && i < with.files.len()
                        {
                            with.files.remove(i);
                        }
                    })
                    .child(icon(&icons::X, 12.0, t.quiet));
                match shown.filter(|p| p.error().is_none()) {
                    Some(picture) => thumb(t, &f.name, picture).child(more.fill(t.raised).pin(Some(2.0), Some(2.0), None, None)),
                    None => blocks::file_chip(t, &f.name, f.bytes.len() as u64).child(more),
                }
            });
            box_ = box_.child(
                row()
                    .w_full()
                    .flex_wrap()
                    .gap(8.0)
                    .px(4.0)
                    .pb(4.0)
                    .children(chips),
            );
        }
    }
    t.glass_lift(
        box_.child(
            row()
                .w_full()
                .items_end()
                .gap(4.0)
                .child(attach)
                .child(row().grow(1.0).min_w(0.0).child(line))
                .children(stop)
                .child(key(l, ready, bot.working)),
        ),
    )
}

fn with_reply(s: &mut State) -> bool {
    with(s).is_some_and(|w| w.reply.is_some())
}

fn key(l: &Look, ready: bool, works: bool) -> El {
    let t = l.t;
    let keys = "mod+enter".parse::<rune::Shortcut>().map_or_else(|_| String::new(), |k| k.menu_display());
    let help = if works { format!("Send · {keys} stops its step and sends now") } else { "Send".into() };
    let (fill, ink) = if ready {
        (t.accent_fill, t.on_accent)
    } else {
        (t.selected, t.faint)
    };
    let el = row()
        .key("send")
        .center()
        .size(32.0, 32.0)
        .radius(radius::SM)
        .fill(fill)
        .role("button")
        .label("Send")
        .help(help)
        .help_above()
        .child(icon(&icons::ARROW_UP, 16.0, ink));
    if !ready {
        return el.disabled(true);
    }
    let el = el
        .hover_fill(theme::toward(fill, rune::Color::BLACK, 0.12))
        .hover_motion(QUICK, QUICK)
        .focusable(true)
        .preserve_focus_on_press(true)
        .on_press(send);
    if l.still { el } else { el.press_scale(0.97) }
}

fn answering(t: &'static theme::Theme, q: &Quote) -> El {
    let words = if q.text.is_empty() {
        "Replying".to_string()
    } else {
        q.text.replace('\n', " ")
    };
    row()
        .w_full()
        .items_center()
        .gap(8.0)
        .mx(8.0)
        .pl(8.0)
        .pr(12.0)
        .py(2.0)
        .border_sides([0.0, 0.0, 0.0, 2.0], t.hairline)
        .child(icon(&icons::REPLY, 12.0, t.quiet))
        .child(
            text(words)
                .font(theme::xs())
                .color(t.quiet)
                .truncate()
                .grow(1.0)
                .min_w(0.0),
        )
        .child(
            row()
                .key("unreply")
                .center()
                .size(16.0, 16.0)
                .radius(radius::XS)
                .hover(t.hover)
                .role("button")
                .label("Don't reply to it")
                .focusable(true)
                .on_press(|s: &mut State, _: &mut Tx| {
                    if let Some(with) = with(s) {
                        with.reply = None;
                    }
                })
                .child(icon(&icons::X, 12.0, t.quiet)),
        )
}
