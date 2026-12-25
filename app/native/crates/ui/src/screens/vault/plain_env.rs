//! A bot's variables, on its General page: how many, and the way to its vault; on a workspace without one, the list
//! itself, where a secret is never shown again.

use link::calls::vault::{Ask, New, Plain, Secret, Var, VarKind, What};
use link::model::BotId;
use rune::{Cx, El, TextEdit, Tx, col, row, text};

use super::env::{self, MOST, Pasted};
use super::fields::{Area, area, let_go, open_secret};
use super::{After, Body, Sheet, Sheeted, dialog as sheeted, has_vault, model, paste, send, team};
use crate::State as App;
use crate::kit::field::field;
use crate::kit::{self, Kind, Menu};
use crate::screens::settings::parts::{
    Tone, add_button, choice, entry, list, live, note, setting, words_button,
};
use crate::screens::settings::{Page, open_bot};
use crate::theme;

const TITLE: &str = "Environment variables";
const ADD: &str = "projects.env.add";

pub struct Form {
    bot: BotId,
    /// The one it changes.
    was: Option<Var>,
    name: TextEdit,
    secret: bool,
    value: TextEdit,
}

impl Drop for Form {
    fn drop(&mut self) {
        let_go(&mut self.value);
    }
}

impl Form {
    fn new(bot: BotId, was: Option<Var>) -> Form {
        let secret = was.as_ref().is_some_and(|v| v.kind == VarKind::Secret);
        let mut value = open_secret(true);
        value.set_revealed(!secret);
        if let Some(plain) = was.as_ref().and_then(|v| v.value.as_ref()) {
            value.insert(&plain.0);
        }
        let name = TextEdit::new(was.as_ref().map_or("", |v| v.name.as_str()));
        Form { bot, was, name, secret, value }
    }

    fn name_problem(&self, all: &[Var]) -> Option<String> {
        let name = self.name.text.trim();
        if self.was.is_some() || name.is_empty() {
            return None;
        }
        let there = all.iter().any(|v| v.name == name);
        let there = there.then(|| format!("{name} is already set: edit it instead."));
        there.or_else(|| env::name_problem(name))
    }

    fn value_problem(&self, all: &[Var]) -> Option<String> {
        let (name, value) = (self.name.text.trim(), &self.value.text);
        let own = env::value_problem(value, self.secret).map(String::from);
        own.or_else(|| match name.is_empty() {
            true => None,
            false => env::total_problem(sizes(all), &[(name, value.len())]),
        })
    }

    fn ready(&self, all: &[Var]) -> bool {
        let named = !self.name.text.trim().is_empty() && self.name_problem(all).is_none();
        named && self.value_problem(all).is_none()
    }
}

fn sizes(all: &[Var]) -> impl Iterator<Item = (&str, u64)> {
    all.iter().map(|v| (v.name.as_str(), v.bytes))
}

fn vars<'a>(s: &'a App, bot: &BotId) -> &'a [Var] {
    let kept = s.screens.vault.vars.as_ref().filter(|(b, _)| b == bot);
    kept.and_then(|(_, kept)| kept.last.as_deref()).unwrap_or(&[])
}

/// The row "Environment variables" of the card "Code" on a bot's General page.
pub fn row_of_bot(s: &App, cx: &mut Cx<App>, bot: &BotId) -> Vec<El> {
    let base = setting(cx, TITLE).reveal("projects.env");
    if has_vault(s) {
        let listed = s.screens.vault.listed(Some(bot), false).and_then(|l| l.got.last.as_ref());
        let of = |all: &std::rc::Rc<Vec<_>>| {
            all.iter().filter(|it| model::on_page(it, true, team(s))).count()
        };
        let line = match listed.map(of) {
            None => "…".into(),
            Some(0) => "None yet.".into(),
            Some(n) => format!("{}.", model::count(n, "variable")),
        };
        let to = bot.clone();
        let press = move |s: &mut App| open_bot(s, to.clone(), Page::BotVault);
        let open = kit::button(cx, "projects.env.open", "Open Vault", Kind::Secondary, press);
        let hint = "Given to every agent the bot starts. They are kept in the bot's vault.";
        return vec![base.hint(hint).line(line).control(open.build()).into()];
    }
    let base = base.hint("Given to every agent the bot starts. Secrets are never shown again.");
    let kept = s.screens.vault.vars.as_ref().filter(|(b, _)| b == bot);
    let Some((_, kept)) = kept else {
        return vec![base.line("…").into()];
    };
    let all = vars(s, bot);
    let (on, full) = (live(s) && kept.last.is_some(), all.len() >= MOST);
    let of = bot.clone();
    let add = add_button(cx, ADD, "Add variable", on, move |s: &mut App| {
        let (new, paste) = (of.clone(), of.clone());
        let items = move |_: &App| {
            let (new, paste) = (new.clone(), paste.clone());
            let new = kit::item("New variable…", move |s: &mut App, _: &mut Tx| {
                s.screens.vault.sheet(Body::Var(Box::new(Form::new(new.clone(), None))));
            });
            let paste = kit::item("Paste .env…", move |s: &mut App, _: &mut Tx| {
                paste::open(s, paste.clone(), false);
            });
            vec![new.disabled(full).into(), paste.into()]
        };
        s.menu = Some(Menu::new(kit::At::UnderEnd(ADD.into()), "Add variable", items));
    });
    let mut out = base.control(add);
    if full {
        out = out.line(format!("It holds the most it can, {MOST}: remove one to add another."));
    }
    let again = {
        let bot = bot.clone();
        move |s: &mut App| s.send(Ask::Read(What::Env(bot.clone())).into())
    };
    if let (None, Some(why)) = (&kept.last, &kept.trouble) {
        let words = format!("Couldn't read them: {}", crate::screens::settings::parts::said(why));
        let button = kit::button(cx, "projects.env.again", "Try again", Kind::Secondary, again);
        let notice = crate::screens::settings::parts::notice;
        out = out.below(notice(cx, Tone::Danger, words, Some(button.build())));
    }
    let one = |(i, var): (usize, &Var)| -> El {
        let (edit, gone, of) = (var.clone(), var.clone(), bot.clone());
        let edit = move |s: &mut App| {
            s.screens.vault.sheet(Body::Var(Box::new(Form::new(of.clone(), Some(edit.clone())))));
        };
        let of = bot.clone();
        let remove = move |s: &mut App| {
            let (name, secret) = (gone.name.clone(), gone.kind == VarKind::Secret);
            s.screens.vault.sheet(Body::VarRemove { bot: of.clone(), name, secret });
        };
        let key = |what: &str| format!("projects.env.{i}.{what}");
        let edit = words_button(cx, key("edit"), "Edit", Tone::Quiet, on, edit);
        let remove = words_button(cx, key("remove"), "Remove", Tone::Quiet, on, remove);
        let row = entry(cx, key("row"), var.name.clone()).line(shown(var));
        row.control(edit.label(format!("Edit {}", var.name)))
            .control(remove.label(format!("Remove {}", var.name)))
            .into()
    };
    if !all.is_empty() {
        out = out.below(list(TITLE, all.iter().enumerate().map(one)));
    }
    vec![out.into()]
}

/// A plain one as it is, on one line; a secret by its fingerprint, which tells two values apart and says nothing of them.
fn shown(var: &Var) -> String {
    match (&var.kind, &var.value) {
        (VarKind::Secret, _) => format!("secret · {}", var.fingerprint.as_deref().unwrap_or("saved")),
        (_, Some(value)) => value.0.lines().next().unwrap_or("").chars().take(120).collect(),
        (_, None) => String::new(),
    }
}

fn form_of(s: &mut App) -> Option<&mut Form> {
    match &mut s.screens.vault.sheet {
        Some(Sheet { n: 0, body: Body::Var(form), .. }) => Some(form),
        _ => None,
    }
}

fn typed(s: &mut App, pick: fn(&mut Form) -> &mut TextEdit) -> &mut TextEdit {
    let mine = &mut s.screens.vault;
    match &mut mine.sheet {
        Some(Sheet { body: Body::Var(form), .. }) => pick(form),
        _ => &mut mine.spare,
    }
}

/// One call for all of it. `key`: that of the bot's machine, which the secrets are sealed to.
fn set(s: &mut App, bot: BotId, set: Vec<(String, New)>, remove: Vec<String>, done: After) {
    let key = s.machines.iter().find(|m| m.id == bot.machine).map(|m| m.box_pub_key.clone());
    let key = key.filter(|key| !key.is_empty());
    send(s, done, true, |n| Ask::EnvSet { n, bot, key, set, remove });
}

fn new(value: &str, secret: bool) -> New {
    match secret {
        true => New::Secret(Secret::new(value)),
        false => New::Plain(Plain(value.into())),
    }
}

fn submit(s: &mut App, _: &mut Tx) {
    let Some(Sheet { n: 0, body: Body::Var(form), .. }) = &s.screens.vault.sheet else {
        return;
    };
    if !form.ready(vars(s, &form.bot)) {
        return;
    }
    let (bot, name) = (form.bot.clone(), form.name.text.trim().to_string());
    let value = new(&form.value.text, form.secret);
    let done = After::Vars(format!("Saved {name}"), "New agents get it.");
    set(s, bot, vec![(name, value)], Vec::new(), done);
}

/// A paste's, all in one call.
pub fn add(s: &mut App, bot: BotId, all: Vec<Pasted>) {
    let good = all.iter().filter(|v| v.problem().is_none());
    let all: Vec<_> = good.map(|v| (v.name.clone(), new(v.value.words(), v.secret))).collect();
    if all.is_empty() {
        return;
    }
    let words = format!("Saved {}", model::count(all.len(), "variable"));
    set(s, bot, all, Vec::new(), After::Vars(words, "New agents get them."));
}

/// What a paste does to the bot's variables, and whether they all fit.
pub fn room(s: &App, cx: &Cx<App>, paste: &paste::Paste) -> (Vec<El>, bool) {
    let t = theme::of(cx);
    let there = vars(s, paste.bot());
    let good: Vec<_> = paste.good().map(|v| (v.name.as_str(), v.value.words().len())).collect();
    let set = |name: &str| there.iter().any(|v| v.name == name);
    let again = good.iter().filter(|(name, _)| set(name)).count();
    let wrong = |words: String| text(words).font(theme::sm()).color(t.danger).wrap();
    let mut out = Vec::new();
    if again > 0 {
        let they = if again == 1 { "it is" } else { "they are" };
        out.push(note(cx, format!("{again} already set: {they} replaced.")));
    }
    let over = there.len() + good.len() - again > MOST;
    if over {
        out.push(wrong(format!("A bot takes at most {MOST} variables.")));
    }
    let total = env::total_problem(sizes(there), &good);
    let fits = !over && total.is_none();
    out.extend(total.map(wrong));
    (out, fits)
}

pub fn dialog(s: &App, cx: &Cx<App>, sheet: &Sheet, form: &Form) -> El {
    let busy = sheet.n != 0;
    let all = vars(s, &form.bot);
    let name = field(cx, "projects.env.name", "Name", &form.name, |s| typed(s, |f| &mut f.name));
    let mut name = name.mono().placeholder("DATABASE_URL").error(form.name_problem(all));
    if form.was.is_none() {
        name = name.autofocus();
    }
    let name = name.disabled(busy || form.was.is_some()).on_submit(submit).build();
    let kinds = [(false, "Plain"), (true, "Secret")];
    let pick = |s: &mut App, secret: bool| {
        if let Some(form) = form_of(s) {
            form.secret = secret;
            form.value.set_revealed(!secret);
        }
    };
    let kind = choice(cx, "projects.env.kind", "Kind", &kinds, form.secret, pick);
    let print = form.was.as_ref().filter(|v| v.kind == VarKind::Secret).map(|v| {
        let print = v.fingerprint.as_deref().unwrap_or("unknown");
        format!("Saved, fingerprint {print}. Type a new value to replace it.")
    });
    let it = Area {
        key: "projects.env.value",
        label: "Value",
        hint: String::new(),
        describe: print.as_deref(),
        mono: true,
        off: busy,
        rows: (2, 10),
    };
    let value = area(cx, it, &form.value, |s| typed(s, |f| &mut f.value), |_, _| {});
    let mut body = vec![name, row().child(kind), value];
    let wrong = form.value_problem(all).filter(|_| !form.value.text.is_empty());
    if let Some(why) = wrong {
        let t = theme::of(cx);
        let why = text(why).font(theme::sm()).color(t.danger).wrap().role("alert");
        body.push(col().w_full().child(why));
    }
    let title = match &form.was {
        Some(was) => format!("Edit {}", was.name),
        None => "Add a variable".into(),
    };
    let words = match form.secret {
        true => "Stored encrypted on the workspace's machines. Never shown again.",
        false => "Shown here and kept by the workspace.",
    };
    let it = Sheeted {
        title,
        words: Some(words.into()),
        body,
        verb: ("Save", "Saving…"),
        kind: Kind::Primary,
        ready: form.ready(all),
        width: super::FORM,
    };
    sheeted(cx, sheet, it, submit)
}

pub fn remove(cx: &Cx<App>, sheet: &Sheet, name: &str, secret: bool) -> El {
    let words = match secret {
        true => "Its value is deleted from the machine; set it again to bring it back.",
        false => "New agents of the bot start without it.",
    };
    let it = Sheeted {
        title: format!("Remove {name}?"),
        words: Some(words.into()),
        body: Vec::new(),
        verb: ("Remove", "Removing…"),
        kind: Kind::Danger,
        ready: true,
        width: super::FORM,
    };
    sheeted(cx, sheet, it, |s, _| {
        let Some(Sheet { n: 0, body: Body::VarRemove { bot, name, .. }, .. }) = &s.screens.vault.sheet
        else {
            return;
        };
        let (bot, name) = (bot.clone(), name.clone());
        let more = "Agents already running keep it until they next start.";
        let done = After::Vars(format!("Removed {name}"), more);
        set(s, bot, Vec::new(), vec![name], done);
    })
}
