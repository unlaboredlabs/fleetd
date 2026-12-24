//! Words to one agent at work: the box over the end of its steps, and what became of those it was sent.

use std::collections::HashMap;

use link::calls::agents::{self, Ask, How, Mode, Stage};
use link::conn::CallError;
use rune::{El, Key, KeyEvent, Shortcut, TextEdit, TextStyle, Tx, col, el, row, text, text_input};

use super::look::Look;
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::Selects;
use crate::theme::{self, QUICK, radius};

pub const FIELD: &str = "steer.field";
pub const DOCK: &str = "steer.dock";
/// The hub's limit, in UTF-16 units.
const MOST: usize = 20_000;
/// Receipts over the box.
const SHOWN: usize = 3;

/// What one agent is told from here. It stays while the app runs: words not sent yet outlive its page.
#[derive(Default)]
pub struct Steer {
    pub edit: TextEdit,
    /// Sent since its page was opened, as the hub answered.
    sent: Vec<agents::Steer>,
    busy: Option<Words>,
    /// The hub may have it: said again it is the same request, which the hub takes once.
    unsure: Option<Words>,
    error: Option<String>,
    /// Asked back: whether that failed.
    back: HashMap<String, bool>,
    /// Whose reason is on show.
    why: Option<String>,
}

struct Words {
    text: String,
    now: bool,
    request: String,
}

/// "20000" as "20,000".
fn grouped(n: usize) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

fn failed(e: &CallError) -> &'static str {
    match e.code.as_str() {
        "forbidden" => "This app isn’t allowed to steer this bot’s agents.",
        "offline" | "disconnected" => "Not connected to the workspace, so it wasn’t sent.",
        "timeout" => "The workspace didn’t answer, and may have it already. Sent again, it still arrives once.",
        "invalid" | "not_found" => "It isn’t running now, so it wasn’t sent.",
        _ => "Couldn’t send it. Try again.",
    }
}

/// How far one came, in words; whether that is bad news, and whether it can be taken back.
fn receipt(s: &agents::Steer) -> (String, Tone) {
    let detail = s.detail.as_deref().unwrap_or_default();
    let quiet = |words: &str| (words.to_string(), Tone::Quiet);
    match &s.stage {
        Stage::Queued if detail.starts_with("queued until") => quiet("Queued until it starts"),
        Stage::Queued if detail.starts_with("waiting for") => {
            quiet("Queued until its computer is back")
        }
        Stage::Queued if s.mode == Mode::Now => quiet("Stopping its current step…"),
        Stage::Queued => quiet("Queued until its next step"),
        Stage::Delivered => quiet(match s.how {
            Some(How::Stopped) => "Delivered: it stopped its step to read this",
            Some(How::Boundary) => "Delivered after its running step",
            Some(How::Turn) => "Delivered: it started on this",
            _ => "Delivered",
        }),
        Stage::Acknowledged => quiet("Acknowledged"),
        Stage::Unacknowledged => ("Delivered, but it hasn’t replied to it".into(), Tone::Warn),
        Stage::Withdrawn => quiet("Withdrawn: it never saw this"),
        Stage::Expired => ("Not delivered: its computer stayed offline too long".into(), Tone::Bad),
        Stage::Failed => ("Didn’t reach it".into(), Tone::Bad),
        Stage::Other(word) => quiet(word),
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Tone {
    Quiet,
    Warn,
    Bad,
}

impl Steer {
    /// Its page opens: what was sent before is the hub's to tell.
    pub fn opened(&mut self) {
        self.sent.clear();
        self.back.clear();
        self.why = None;
    }

    /// The newest first: the hub's list, and before that has them those sent from here.
    fn receipts<'a>(&'a self, listed: &'a [agents::Steer], task: &str) -> Vec<&'a agents::Steer> {
        let mut out: Vec<&agents::Steer> = Vec::new();
        let mine = listed.iter().filter(|s| s.by.kind == "human" && s.target.task.as_deref() == Some(task));
        for one in mine.chain(&self.sent) {
            match out.iter_mut().find(|s| s.id == one.id) {
                // The list may be from before this one's last step.
                Some(held) if held.stage == Stage::Queued => *held = one,
                Some(_) => {}
                None => out.push(one),
            }
        }
        out.sort_by_key(|s| std::cmp::Reverse(s.id[1.min(s.id.len())..].parse::<u64>().unwrap_or(0)));
        out.truncate(SHOWN);
        out
    }
}

/// The hub took it, or didn't.
pub fn heard(s: &mut App, request: &str, got: Result<Box<agents::Steer>, CallError>) {
    let all = s.screens.panel.steers.values_mut();
    let mine = |st: &&mut Steer| st.busy.as_ref().is_some_and(|w| w.request == request);
    let Some(steer) = all.into_iter().find(mine) else {
        return;
    };
    let Some(words) = steer.busy.take() else { return };
    match got {
        Ok(sent) => {
            // What was typed since stays.
            if steer.edit.text.trim() == words.text {
                steer.edit.clear();
            }
            steer.sent.push(*sent);
        }
        Err(e) => {
            steer.error = Some(failed(&e).into());
            if e.code == "timeout" {
                steer.unsure = Some(words);
            }
        }
    }
}

pub fn took_back(s: &mut App, id: &str, got: Result<Box<agents::Steer>, CallError>) {
    let all = s.screens.panel.steers.values_mut();
    let Some(steer) = all.into_iter().find(|st| st.back.contains_key(id)) else {
        return;
    };
    match got {
        Ok(now) => {
            steer.back.remove(id);
            steer.sent.retain(|s| s.id != id);
            steer.sent.push(*now);
        }
        Err(_) => {
            steer.back.insert(id.into(), true);
        }
    }
}

fn mine(s: &mut App) -> Option<&mut Steer> {
    let task = super::agent(s)?.to_string();
    Some(s.screens.panel.steers.entry(task).or_default())
}

fn send(s: &mut App, now: bool) {
    let Some(task) = super::agent(s).map(String::from) else {
        return;
    };
    let steer = s.screens.panel.steers.entry(task.clone()).or_default();
    let text = steer.edit.text.trim().to_string();
    if text.is_empty() || steer.busy.is_some() {
        return;
    }
    let long = text.encode_utf16().count();
    if long > MOST {
        let (most, long) = (grouped(MOST), grouped(long));
        steer.error = Some(format!("A steer is at most {most} characters; this is {long}."));
        return;
    }
    let again = steer.unsure.take().filter(|w| w.text == text && w.now == now);
    let request = again.map_or_else(agents::fresh, |w| w.request);
    steer.error = None;
    steer.busy = Some(Words { text: text.clone(), now, request: request.clone() });
    s.send(Ask::Steer { task, text, now, request }.into());
}

/// "⌘↵", as this computer writes it.
fn stops() -> String {
    "mod+enter".parse::<Shortcut>().map(|s| s.menu_display()).unwrap_or_default()
}

fn line(look: &Look, st: &Steer, one: &agents::Steer) -> El {
    let t = look.t;
    let (words, tone) = receipt(one);
    let ink = match tone {
        Tone::Quiet => t.quiet,
        Tone::Warn => t.warning,
        Tone::Bad => t.danger,
    };
    let says = |words: String, ink| text(words).font(theme::xs()).color(ink);
    let full = words.clone();
    let words = says(words, ink);
    // The agent's own words give way, not how far this one came.
    let words = if one.quote.is_some() { words.nowrap() } else { words.truncate().min_w(0.0).shrink().help_when_truncated(full) };
    let mut stage = row().w_full().min_w(0.0).gap(8.0).child(words);
    if let Some(quote) = &one.quote {
        let quote = quote.split_whitespace().collect::<Vec<_>>().join(" ");
        stage = stage.child(says(format!("“{quote}”"), t.quiet).truncate().min_w(0.0).shrink().help(quote));
    }
    let small = |key: String, label: &str, press: Box<dyn Fn(&mut App)>| {
        row()
            .key(key)
            .role("button")
            .label(label)
            .focusable(true)
            .radius(radius::XS)
            .focus_ring(2.0, 2.0, t.focus)
            .on_press(move |s: &mut App, _: &mut Tx| press(s))
            .child(says(label.into(), t.link).nowrap())
    };
    let back = st.back.get(&one.id).copied();
    if one.stage == Stage::Queued && back != Some(false) {
        let id = one.id.clone();
        stage = stage.child(small(format!("steer.back.{id}"), "Withdraw", Box::new(move |s| {
            if let Some(st) = mine(s) {
                st.back.insert(id.clone(), false);
                s.send(Ask::TakeBack(id.clone()).into());
            }
        })));
    }
    let reason = one.detail.as_ref().filter(|_| tone == Tone::Bad);
    let open = st.why.as_ref() == Some(&one.id);
    if reason.is_some() {
        let id = one.id.clone();
        let label = if open { "Hide details" } else { "Details" };
        stage = stage.child(small(format!("steer.why.{id}"), label, Box::new(move |s| {
            if let Some(st) = mine(s) {
                st.why = (!open).then(|| id.clone());
            }
        })));
    }
    let lost = back == Some(true) && one.stage == Stage::Queued;
    col()
        .key(format!("steer.{}", one.id))
        .role("listitem")
        .w_full()
        .pl(8.0)
        .border_sides([0.0, 0.0, 0.0, 2.0], t.hairline)
        .child(
            says(one.text.split_whitespace().collect::<Vec<_>>().join(" "), t.quiet)
                .truncate()
                .min_w(0.0)
                .help_when_truncated(one.text.clone()),
        )
        .child(stage)
        .children(reason.filter(|_| open).map(|why| says(why.clone(), t.quiet).wrap().selects(t)))
        .children(lost.then(|| says("Couldn’t take it back; it may be delivered already.".into(), t.danger).wrap()))
}

/// The box, floating over the end of the agent's steps.
pub fn dock(s: &App, look: &Look, task: &str, listed: &[agents::Steer]) -> El {
    let t = look.t;
    let none = Steer::default();
    let st = s.screens.panel.steers.get(task).unwrap_or(&none);
    let ready = !st.edit.text.trim().is_empty() && st.busy.is_none();
    let style = TextStyle::new(theme::sm().size, 400.0).lh(theme::sm().line_height);
    let field = text_input(&st.edit, style)
        .key(FIELD)
        .label("Steer this agent")
        .placeholder("Steer this agent", t.faint)
        .color(t.text)
        .caret(t.text, t.link.alpha(0.28))
        .dir_by_paragraph()
        .spellcheck(true)
        .w_full()
        .min_h(style.line_height)
        .max_h(6.0 * style.line_height)
        .on_edit(|s: &mut App| {
            let task = super::agent(s).unwrap_or_default().to_string();
            &mut s.screens.panel.steers.entry(task).or_default().edit
        })
        .on_input_change(|s: &mut App, tx: &mut Tx| {
            crate::face::hold(tx.clock());
            if let Some(st) = mine(s) {
                st.error = None;
            }
        })
        .on_submit(|s: &mut App, _: &mut Tx| send(s, false))
        .on_input_key(|s: &mut App, e: &KeyEvent, tx: &mut Tx| {
            match e.key {
                Key::Enter if e.mods.cmd || e.mods.ctrl => send(s, true),
                Key::Escape => super::frame::escape(s, tx),
                _ => return false,
            }
            true
        });
    let (fill, ink) = if ready { (t.accent_fill, t.on_accent) } else { (t.selected, t.faint) };
    let key = row()
        .key("steer.send")
        .center()
        .size(28.0, 28.0)
        .radius(radius::SM)
        .fill(fill)
        .role("button")
        .label("Send the steer")
        .help(format!("Send at its next step · {} stops its current step", stops()))
        .help_above()
        .child(icon(&icons::ARROW_UP, 14.0, ink));
    let key = if ready {
        key.hover_fill(fill.mix(rune::Color::BLACK, 0.12))
            .hover_motion(QUICK, QUICK)
            .focusable(true)
            .focus_ring(2.0, 2.0, t.focus)
            .on_press(|s: &mut App, _: &mut Tx| send(s, false))
    } else {
        key.disabled(true)
    };
    let receipts = st.receipts(listed, task);
    let mut box_ = col()
        .w_full()
        .padding(4.0)
        .gap(4.0)
        .radius(radius::COMPOSER)
        .fill(t.raised)
        .border(1.0, t.text.alpha(0.13));
    if !receipts.is_empty() {
        let receipts = receipts.into_iter().map(|r| line(look, st, r));
        box_ = box_.child(col().key("steer.list").role("list").label("Your steers").gap(6.0).px(8.0).pt(6.0).children(receipts));
    }
    if let Some(error) = &st.error {
        let error = text(error.clone()).font(theme::xs()).color(t.danger).wrap();
        box_ = box_.child(error.key("steer.error").px(8.0).pt(4.0).role("alert"));
    }
    let box_ = box_.child(
        row()
            .key("steer.write")
            .w_full()
            .items_end()
            .gap(4.0)
            .child(row().grow(1.0).min_w(0.0).px(8.0).py(4.0).child(field))
            .child(key),
    );
    let shade = el().absolute(0.0, 0.0).w_full().h_full().inert().gradient(t.panel.alpha(0.0), t.panel);
    col()
        .key(DOCK)
        .pin(Some(0.0), None, Some(0.0), Some(0.0))
        .pt(16.0)
        .px(12.0)
        .pb(12.0)
        .child(shade)
        .child(t.glass_lift(box_))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn figures_are_grouped() {
        assert_eq!([7, 999, 1000, 20_000, 1_234_567].map(grouped), ["7", "999", "1,000", "20,000", "1,234,567"]);
    }
}
