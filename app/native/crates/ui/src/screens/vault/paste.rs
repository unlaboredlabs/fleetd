//! A pasted `.env` as a bot's variables in the vault: each a secret unless the person makes it plain, saved one by one.
//! One that fails holds up no other: it is named once the rest are through, and Save tries it again.

use std::hash::{BuildHasher, RandomState};

use link::calls::vault::{Ask, Fields, Item, Kind as Of, Save, Scope, To};
use link::model::{BotId, Trouble};
use rune::{Cx, El, TextEdit, Tx, col, row, text};

use super::env::{self, Pasted};
use super::fields::{Area, area, let_go, open_secret};
use super::list::shared_by;
use super::{After, Body, Sheet, Sheeted, dialog as sheeted, model, plain_env, said, send};
use crate::State as App;
use crate::kit::{Kind, Toast};
use crate::screens::settings::parts::choice;
use crate::theme;

pub struct Paste {
    bot: BotId,
    /// Into the vault, else to a workspace without one.
    vault: bool,
    text: TextEdit,
    pub vars: Vec<Pasted>,
    saved: Vec<Saved>,
    /// Those of this round that didn't go through, and why.
    failed: Vec<(String, String)>,
    marks: RandomState,
}

struct Saved {
    name: String,
    /// Of its value: pasted anew it is saved again. It is made with a key of this paste's own, so it says nothing of
    /// the value.
    mark: u64,
    item: Option<String>,
}

impl Drop for Paste {
    fn drop(&mut self) {
        let_go(&mut self.text);
    }
}

impl Paste {
    fn mark(&self, it: &Pasted) -> u64 {
        self.marks.hash_one((it.value.words(), it.secret))
    }

    fn is_saved(&self, it: &Pasted) -> bool {
        self.saved.iter().any(|was| was.name == it.name && was.mark == self.mark(it))
    }

    /// All that are still to save.
    fn left(&self) -> impl Iterator<Item = &Pasted> {
        self.vars.iter().filter(|v| v.problem().is_none() && !self.is_saved(v))
    }

    /// The one whose turn it is in this round.
    fn turn(&self) -> Option<&Pasted> {
        self.left().find(|v| self.failed.iter().all(|(name, _)| *name != v.name))
    }

    /// Reads it again, keeping what the person chose for a variable that hasn't changed.
    fn read(&mut self) {
        let mut next = env::parse(&self.text.text);
        for var in &mut next {
            let was = self.vars.iter().find(|v| v.name == var.name);
            if let Some(was) = was.filter(|was| was.value.words() == var.value.words()) {
                var.secret = was.secret;
            }
        }
        self.vars = next;
    }

    /// Which didn't go through, those with the same reason together, and how many did.
    fn trouble(&self) -> String {
        let mut whys: Vec<(&str, Vec<&str>)> = Vec::new();
        for (name, why) in &self.failed {
            match whys.iter_mut().find(|(w, _)| w == why) {
                Some((_, names)) => names.push(name),
                None => whys.push((why, vec![name])),
            }
        }
        let mut lines: Vec<_> = whys.iter().map(|(why, names)| format!("{}: {why}", names.join(", "))).collect();
        if !self.saved.is_empty() {
            lines.push(format!("Saved {}.", model::count(self.saved.len(), "variable")));
        }
        lines.join("\n")
    }
}

pub fn open(s: &mut App, bot: BotId, vault: bool) {
    let paste = Paste {
        bot,
        vault,
        text: open_secret(true),
        vars: Vec::new(),
        saved: Vec::new(),
        failed: Vec::new(),
        marks: RandomState::new(),
    };
    s.screens.vault.sheet(Body::Paste(paste));
}

fn paste_of(s: &mut App) -> Option<&mut Paste> {
    match &mut s.screens.vault.sheet {
        Some(Sheet { n: 0, body: Body::Paste(paste), .. }) => Some(paste),
        _ => None,
    }
}

fn at(s: &mut App) -> &mut TextEdit {
    let mine = &mut s.screens.vault;
    match &mut mine.sheet {
        Some(Sheet { body: Body::Paste(paste), .. }) => &mut paste.text,
        _ => &mut mine.spare,
    }
}

fn submit(s: &mut App, _: &mut Tx) {
    let Some(paste) = paste_of(s) else { return };
    if !paste.vault {
        let (bot, vars) = (paste.bot.clone(), paste.vars.clone());
        return plain_env::add(s, bot, vars);
    }
    paste.failed.clear();
    next(s);
}

/// The bot's own variable of this name, which a new value goes to: the hub makes no second one.
fn there<'a>(s: &'a App, paste: &'a Paste, name: &str) -> Option<&'a str> {
    let made = paste.saved.iter().find(|was| was.name == name);
    if let Some(item) = made.and_then(|was| was.item.as_deref()) {
        return Some(item);
    }
    let own = |it: &&Item| {
        let plain = it.kind == Of::Env && it.scope == Scope::Project && it.meta.sink.is_none();
        plain && it.env.as_deref() == Some(name) && shared_by(it, &paste.bot).is_none()
    };
    let listed = s.screens.vault.listed(Some(&paste.bot), false)?;
    listed.got.last.as_ref()?.iter().find(own).map(|it| it.id.as_str())
}

/// Saves the next one; false once there is none.
fn next(s: &mut App) -> bool {
    let Some(Sheet { n: 0, body: Body::Paste(paste), .. }) = &s.screens.vault.sheet else {
        return false;
    };
    let Some(var) = paste.turn() else { return false };
    let mut fields = Fields::default();
    fields.put("value", var.value.words());
    let to = match there(s, paste, &var.name) {
        Some(item) => To::Item(item.into()),
        None => To::Env(var.name.clone(), paste.bot.clone()),
    };
    let (label, secret) = (var.name.clone(), Some(var.secret));
    let save = Save { to, label, sites: None, secret, fields };
    send(s, After::Pasted, true, |n| Ask::Save { n, save });
    true
}

/// One is through, or not: the next one's turn, and after the last what became of them all. The dialog waits for it.
pub fn answered(s: &mut App, got: Result<Option<Box<Item>>, Trouble>) {
    if let Some(sheet) = &mut s.screens.vault.sheet {
        sheet.n = 0;
    }
    let Some(paste) = paste_of(s) else { return };
    let Some((name, mark)) = paste.turn().map(|v| (v.name.clone(), paste.mark(v))) else {
        return;
    };
    match got {
        Ok(item) => {
            paste.saved.retain(|was| was.name != name);
            let item = item.map(|it| it.id);
            paste.saved.push(Saved { name, mark, item });
        }
        Err(why) => paste.failed.push((name, said(&why))),
    }
    let (count, trouble) = (paste.saved.len(), (!paste.failed.is_empty()).then(|| paste.trouble()));
    if next(s) {
        return;
    }
    let mine = &mut s.screens.vault;
    match (trouble, &mut mine.sheet) {
        (Some(why), Some(sheet)) => sheet.trouble = Some(why),
        _ => {
            mine.close();
            let title = format!("Saved {}", model::count(count, "variable"));
            s.toast = Some(Toast::new(title, "Agents get them from their next start.").good());
        }
    }
}

pub fn dialog(s: &App, cx: &Cx<App>, sheet: &Sheet, paste: &Paste) -> El {
    let t = theme::of(cx);
    let busy = sheet.n != 0;
    let it = Area {
        key: "vault.paste",
        label: ".env contents",
        hint: "DATABASE_URL=postgres://localhost/app\nSTRIPE_KEY=sk_test_…".into(),
        describe: None,
        mono: true,
        off: busy,
        rows: (5, 14),
    };
    let changed = |s: &mut App, _: &mut Tx| {
        if let Some(paste) = paste_of(s) {
            paste.read();
        }
    };
    let mut body = vec![area(cx, it, &paste.text, at, changed)];
    let one = |(i, var): (usize, &Pasted)| {
        let name = text(var.name.clone()).font(theme::xs().mono().lh(20.0)).color(t.text);
        let pick = move |s: &mut App, secret| {
            if let Some(var) = paste_of(s).and_then(|p| p.vars.get_mut(i)) {
                var.secret = secret;
            }
        };
        let kinds = [(true, "Secret"), (false, "Plain")];
        let label = format!("{} is", var.name);
        let mut out = row().role("listitem").label(var.name.clone()).w_full().min_h(32.0);
        out = out.items_center().gap(12.0).child(name.truncate().grow(1.0).min_w(0.0));
        if let Some(why) = var.problem() {
            out = out.child(text(why).font(theme::xs()).color(t.danger).wrap().shrink());
        }
        out.child(match paste.is_saved(var) {
            true => text("Saved").font(theme::sm()).color(t.quiet),
            false => choice(cx, &format!("vault.paste.{i}"), &label, &kinds, var.secret, pick),
        })
    };
    if !paste.vars.is_empty() {
        let all = paste.vars.iter().enumerate().map(one);
        body.push(col().w_full().gap(8.0).role("list").label("Variables").children(all));
    }
    let left = paste.left().count();
    let (words, add, fits) = if paste.vault {
        let words = "Each line becomes a variable. A name that's already in the vault here gets the new value.";
        let add = if left == 0 { "Save".into() } else { format!("Save {left}") };
        (words, add, true)
    } else {
        let (notes, fits) = plain_env::room(s, cx, paste);
        body.extend(notes);
        let words = "Each variable starts as a secret. A variable already set is replaced.";
        (words, format!("Add {}", model::count(left, "variable")), fits)
    };
    let it = Sheeted {
        title: "Paste a .env".into(),
        words: Some(words.into()),
        body,
        verb: (&add, "Saving…"),
        kind: Kind::Primary,
        ready: left > 0 && fits,
        width: super::WIDE,
    };
    sheeted(cx, sheet, it, submit)
}

/// The bot it is for, and what of it can be saved.
impl Paste {
    pub fn bot(&self) -> &BotId {
        &self.bot
    }

    pub fn good(&self) -> impl Iterator<Item = &Pasted> {
        self.vars.iter().filter(|v| v.problem().is_none())
    }
}
