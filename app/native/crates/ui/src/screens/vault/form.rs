//! Adding an item, or changing one. An edit never shows what the item holds but a plain variable's value: a field left
//! empty stays as it is. What is typed goes into the call as it is read from its fields, and is wiped with the form.

use link::calls::vault::{Ask, Item, Save, To};
use link::model::BotId;
use rune::{Cx, El, LocalTime, TextEdit, Tx, col, row, text};

use super::fields::{Area, area, clearable, let_go, masked, open_secret, pair};
use super::model::{self, Draft, Field, Sort};
use super::{After, Body, Sheet, Sheeted, dialog as sheeted, send};
use crate::State as App;
use crate::kit::field::field;
use crate::kit::{self, Kind};
use crate::theme;

const LABEL: &str = "vault.label";
const SITES: &str = "vault.sites";
const NAME: &str = "vault.env-name";

pub struct Form {
    sort: Sort,
    /// The one it changes.
    item: Option<Box<Item>>,
    /// Whose a new variable is.
    bot: Option<BotId>,
    secret: bool,
    /// Fields of the item to empty, by their inputs.
    cleared: Vec<&'static str>,
    /// What is typed, by its input's key.
    edits: Vec<(&'static str, TextEdit)>,
}

impl Drop for Form {
    fn drop(&mut self) {
        self.edits.iter_mut().for_each(|(_, edit)| let_go(edit));
    }
}

impl Form {
    fn new(sort: Sort, item: Option<Box<Item>>, bot: Option<BotId>) -> Form {
        let own = |f: &Field| {
            let edit = match (sort, f.key) {
                (_, "password" | "totp" | "cvc") => masked(),
                (_, "number" | "expiry" | "notes" | "value") => open_secret(f.lines),
                _ => TextEdit::new(""),
            };
            (f.input, edit)
        };
        let mut edits: Vec<_> = sort.fields().iter().map(own).collect();
        edits.extend([LABEL, SITES, NAME].map(|key| (key, TextEdit::new(""))));
        let secret = item.as_deref().is_none_or(model::is_secret);
        let mut out = Form { sort, item, bot, secret, cleared: Vec::new(), edits };
        if let Some(it) = out.item.take() {
            out.put(LABEL, model::title(&it));
            out.put(SITES, &it.meta.sites.join("\n"));
            // The key of a value an agent asked for is no name.
            out.put(NAME, model::title(&it));
            if let Some(value) = &it.value {
                out.put("vault.value", &value.0);
            }
            out.item = Some(it);
        }
        out
    }

    fn put(&mut self, key: &str, words: &str) {
        if let Some((_, edit)) = self.edits.iter_mut().find(|(k, _)| *k == key) {
            edit.clear();
            edit.insert(words);
        }
    }

    fn edit(&self, key: &str) -> Option<&TextEdit> {
        self.edits.iter().find(|(k, _)| *k == key).map(|(_, edit)| edit)
    }

    fn words(&self, key: &str) -> &str {
        self.edit(key).map_or("", |edit| edit.text.as_str())
    }

    /// Whether the item has this field, which its form may then empty.
    fn may_clear(&self, f: &Field) -> bool {
        let Some(it) = &self.item else { return false };
        let has = it.meta.fields.as_ref().is_none_or(|all| all.iter().any(|k| k == f.key));
        has && self.sort.clearable(f.key)
    }

    /// The call, or what is wrong with what is typed.
    fn save(&self) -> Result<Save, String> {
        let all = self.sort.fields();
        let fields: Vec<_> = all.iter().map(|f| (f.key, self.words(f.input))).collect();
        let gone = |f: &&Field| self.cleared.contains(&f.input);
        let cleared: Vec<_> = all.iter().filter(gone).map(|f| f.key).collect();
        let draft = Draft {
            sort: self.sort,
            editing: self.item.is_some(),
            label: self.words(LABEL),
            sites: self.words(SITES),
            name: self.words(NAME),
            secret: self.secret,
            plain_before: self.item.as_deref().is_some_and(|it| !model::is_secret(it)),
            cleared: &cleared,
            fields: &fields,
        };
        let now = LocalTime::at(crate::now());
        let checked = model::check(&draft, (now.year as u32, now.month))?;
        let env = self.sort == Sort::Env;
        let to = match (&self.item, &self.bot) {
            (Some(it), _) => To::Item(it.id.clone()),
            (None, Some(bot)) if env => To::Env(checked.label.clone(), bot.clone()),
            (None, _) => To::Team(self.sort.kind()),
        };
        // A token is a login with no website, so nothing fills it on a site.
        let sited = matches!(self.sort, Sort::Login | Sort::Token | Sort::Address);
        Ok(Save {
            to,
            label: checked.label,
            sites: sited.then_some(checked.sites),
            secret: env.then_some(self.secret),
            fields: checked.fields,
        })
    }
}

pub fn add(s: &mut App, sort: Sort, bot: Option<BotId>) {
    s.screens.vault.sheet(Body::Form(Form::new(sort, None, bot)));
}

pub fn edit(s: &mut App, item: Item) {
    let form = Form::new(Sort::of(&item), Some(Box::new(item)), None);
    s.screens.vault.sheet(Body::Form(form));
}

fn form_of(s: &mut App) -> Option<&mut Form> {
    match &mut s.screens.vault.sheet {
        Some(Sheet { n: 0, body: Body::Form(form), .. }) => Some(form),
        _ => None,
    }
}

/// Marks a field the item has to be emptied, or takes that back.
pub fn clear(s: &mut App, key: &'static str) {
    let Some(form) = form_of(s) else { return };
    let was = form.cleared.len();
    form.cleared.retain(|k| *k != key);
    if form.cleared.len() == was {
        form.cleared.push(key);
    }
    form.put(key, "");
}

/// Where a field's words live, for as long as its form is open.
fn at(key: &'static str) -> impl for<'a> Fn(&'a mut App) -> &'a mut TextEdit + 'static {
    move |s| {
        let mine = &mut s.screens.vault;
        let form = match &mut mine.sheet {
            Some(Sheet { body: Body::Form(form), .. }) => Some(form),
            _ => None,
        };
        let edit = form.and_then(|f| f.edits.iter_mut().find(|(k, _)| *k == key));
        edit.map_or(&mut mine.spare, |(_, edit)| edit)
    }
}

fn submit(s: &mut App, _: &mut Tx) {
    let Some(form) = form_of(s) else { return };
    let after = if form.item.is_some() { After::Edited } else { After::Added };
    match form.save() {
        Ok(save) => send(s, after, true, |n| Ask::Save { n, save }),
        Err(why) => {
            if let Some(sheet) = &mut s.screens.vault.sheet {
                sheet.trouble = Some(why);
            }
        }
    }
}

/// How a field of a form differs from the plain one.
#[derive(Default)]
struct Look<'a> {
    label: Option<&'a str>,
    hint: &'a str,
    describe: Option<&'a str>,
    mono: bool,
    focus: bool,
    off: bool,
}

fn line(cx: &Cx<App>, sheet: &Sheet, form: &Form, key: &'static str, look: Look) -> El {
    let Some(edit) = form.edit(key) else { return rune::el() };
    let label = look.label.unwrap_or("Name");
    let mut out = field(cx, key, label, edit, at(key)).placeholder(look.hint);
    if look.mono {
        out = out.mono();
    }
    if look.focus {
        out = out.autofocus();
    }
    if let Some(words) = look.describe {
        out = out.describe(words);
    }
    out.disabled(look.off || sheet.n != 0).on_submit(submit).build()
}

/// A field of the item's own, which an edit never shows.
fn sealed(cx: &Cx<App>, sheet: &Sheet, form: &Form, key: &str, look: Look) -> El {
    let Some(f) = form.sort.fields().iter().find(|f| f.key == key) else {
        return rune::el();
    };
    let cleared = form.cleared.contains(&f.input);
    let keeps = form.item.is_some() && (form.sort != Sort::Env || form.secret);
    let hint = match (cleared, keeps) {
        (true, _) => "Cleared when you save",
        (false, true) => "Unchanged",
        (false, false) => look.hint,
    };
    let label = look.label.unwrap_or(f.label);
    let off = cleared || look.off;
    let input = if f.lines {
        let Some(edit) = form.edit(f.input) else { return rune::el() };
        let hint = hint.to_string();
        let (mono, off) = (look.mono, off || sheet.n != 0);
        let it = Area { key: f.input, label, hint, describe: None, mono, off, rows: (2, 10) };
        area(cx, it, edit, at(f.input), |_, _| {})
    } else {
        line(cx, sheet, form, f.input, Look { label: Some(label), hint, off, ..look })
    };
    match form.may_clear(f) {
        true => clearable(cx, input, label, cleared, f.input),
        false => input,
    }
}

/// A switch before what it switches, which has a line of its own.
fn switched(cx: &Cx<App>, on: El, title: &str, words: &str) -> El {
    let t = theme::of(cx);
    let title = text(title).font(theme::md()).color(t.text).a11y_hidden();
    let words = text(words).font(theme::xs()).color(t.quiet).wrap();
    let says = col().grow(1.0).min_w(0.0).gap(2.0).child(title).child(words);
    row().w_full().items_start().gap(8.0).child(on).child(says)
}

pub fn dialog(_: &App, cx: &Cx<App>, sheet: &Sheet, form: &Form) -> El {
    let editing = form.item.as_deref();
    let line = |key, look| line(cx, sheet, form, key, look);
    let sealed = |key, look| sealed(cx, sheet, form, key, look);
    let brand = model::brand_of(&form.words("vault.number").replace(' ', ""));
    let named = |hint| line(LABEL, Look { hint, focus: true, ..Look::default() });
    let sites = |label, describe| {
        let edit = form.edit(SITES)?;
        let (hint, describe, off) = ("amazon.com".into(), Some(describe), sheet.n != 0);
        let it = Area { key: SITES, label, hint, describe, mono: false, off, rows: (1, 5) };
        Some(area(cx, it, edit, at(SITES), |_, _| {}))
    };
    let mono = |hint| Look { hint, mono: true, ..Look::default() };
    let mut body = Vec::new();
    match form.sort {
        Sort::Env => {
            let keeps = "A variable keeps its name. To rename it, add a new one and delete this.";
            let (describe, off) = (editing.map(|_| keeps), editing.is_some());
            body.push(line(NAME, Look { describe, off, focus: !off, ..mono("STRIPE_KEY") }));
            let hint = if form.secret { "" } else { "Shown as it is" };
            body.push(sealed("value", mono(hint)));
            let words = if form.secret {
                "Masked in every list and log. To see it again, your computer asks you first."
            } else {
                "Shown as it is, in lists too."
            };
            let toggle = |s: &mut App| {
                if let Some(form) = form_of(s) {
                    form.secret = !form.secret;
                }
            };
            let on = kit::switch(cx, "vault.secret", "Secret", form.secret, sheet.n != 0, toggle);
            body.push(switched(cx, on, "Secret", words));
        }
        Sort::Token => {
            let describe = Some("What it is for, so you know it when you pick it.");
            let hint = "Linear API key";
            body.push(line(LABEL, Look { hint, describe, focus: true, ..Look::default() }));
            body.push(sealed("password", mono("Paste token")));
        }
        Sort::Card => {
            let named_so = brand.map_or("Visa", |b| model::brand_name(Some(b)));
            body.push(named(&format!("{named_so} (Personal)")));
            body.push(sealed("number", mono("4242 4242 4242 4242")));
            let cvc = if brand == Some("amex") { "4 digits" } else { "3 digits" };
            body.push(pair(sealed("expiry", mono("MM/YY")), sealed("cvc", mono(cvc))));
            body.push(sealed("name", Look::default()));
        }
        Sort::Login => {
            let words = "Where it signs in, one per line. A pasted address is cut to its site.";
            body.push(named("Amazon"));
            body.extend(sites("Websites", words));
            body.push(sealed("username", Look::default()));
            body.push(sealed("password", Look::default()));
            let hint = "The setup key, or the otpauth:// link in its QR code";
            body.push(sealed("totp", Look { hint, ..Look::default() }));
            body.push(sealed("notes", Look::default()));
        }
        Sort::Address => {
            let words = "Where else it may fill, besides checkouts and the sites the vault has logins for.";
            body.push(named("Home"));
            body.extend(sites("Websites (optional)", words));
            for f in form.sort.fields() {
                let country = f.key == "country";
                let label = if country { "Country (two letters)" } else { f.label };
                let hint = if country { "DE" } else { "" };
                body.push(sealed(f.key, Look { label: Some(label), hint, ..Look::default() }));
            }
        }
    }
    let (title, words, verb) = match editing {
        Some(it) => {
            let words = match model::is_secret(it) || form.sort != Sort::Env {
                true => {
                    "Its saved values aren't shown here. Type a new one to replace it; leave a field empty to keep it."
                }
                false => "Its value is shown here and in lists.",
            };
            (format!("Edit {}", model::title(it)), words, "Save")
        }
        None => {
            let title = format!("New {}", form.sort.one().to_lowercase());
            (title, "Encrypted on this computer before it's sent to the workspace.", "Add")
        }
    };
    let it = Sheeted {
        title,
        words: Some(words.into()),
        body,
        verb: (verb, "Saving…"),
        kind: Kind::Primary,
        ready: true,
        width: super::FORM,
    };
    sheeted(cx, sheet, it, submit)
}
