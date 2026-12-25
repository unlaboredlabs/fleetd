//! Agents from outside that may write to the bots: Claude or ChatGPT signed in with a fleetd account, a script with a key
//! made here. What each reaches, whether it can only read, and where it hears back. A key, a setup prompt and a
//! webhook's secret are on show once, in the dialog that made them, and gone with it.

use std::rc::Rc;

use link::calls::connections::{
    Ask,
    agents::{self, Access, Agent, Did, Once},
};
use link::model::{BotId, Trouble};
use rune::{Cx, El, TextEdit, Tx, col, row, text};

use super::dialogs::{self, Dialog, Over, cancel, frame, main_button};
use super::items::{Thing, foot, key, leave, wide_fact};
use super::model;
use super::rows::{self, Bots, Line, Walk};
use super::sheet::Page;
use super::{State, View, marks, mine, open};
use crate::State as App;
use crate::kit::{self, Item, Kind, field::field};
use crate::screens::settings::parts::{self, Tone};
use crate::theme::{self, Theme, Weight, radius};

pub const COPY_PROMPT: &str = "connections.made.prompt";

/// What was just made, to copy now or never.
pub struct Made {
    name: String,
    key: Once,
    prompt: Once,
}

impl Made {
    pub fn prompt(&self) -> Option<String> {
        let words = self.prompt.words();
        (!words.is_empty()).then(|| words.into())
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Going {
    Save,
    /// The same address again: it starts once more after it was stopped.
    Again,
    Remove,
    Test,
}

/// The dialog of where an app hears back.
pub struct Hook {
    pub id: String,
    secret: Option<Once>,
    said: Option<(bool, String)>,
    going: Option<Going>,
}

// Acts

fn change(s: &mut App, id: &str, ask: agents::Ask, change: impl FnOnce(&mut Agent)) {
    let me = mine(s);
    let Some(all) = &mut me.agents.last else { return };
    let Some(agent) = all.all.iter_mut().find(|a| a.id == id) else { return };
    me.agent_changes.insert(id.into(), (agent.clone(), None));
    change(agent);
    s.send(Ask::Agent(ask).into());
}

fn put(me: &mut State, new: Agent) {
    let Some(all) = &mut me.agents.last else { return };
    match all.all.iter_mut().find(|a| a.id == new.id) {
        Some(old) => *old = new,
        None => all.all.push(new),
    }
}

pub fn heard(me: &mut State, ask: agents::Ask, got: Result<Did, Trouble>) {
    match ask {
        agents::Ask::Access { id, .. } | agents::Ask::Bots { id, .. } => match got {
            Ok(Did::Changed(agent)) => {
                me.agent_changes.remove(&id);
                put(me, agent);
            }
            Ok(_) => {}
            Err(why) => {
                if let Some((was, wrong)) = me.agent_changes.get_mut(&id) {
                    *wrong = Some(why);
                    let was = was.clone();
                    put(me, was);
                }
            }
        },
        agents::Ask::Disconnect(id) => {
            let its = |over: &Over| matches!(over, Over::DropAgent(of) if *of == id);
            match got {
                Ok(_) => {
                    if let Some(all) = &mut me.agents.last {
                        all.all.retain(|a| a.id != id);
                    }
                    dialogs::done(me, its);
                }
                Err(why) => dialogs::failed(me, its, parts::said(&why)),
            }
        }
        agents::Ask::Make { .. } => match got {
            Ok(Did::Made { agent, key, prompt }) => {
                let name = agent.name.clone();
                put(me, agent);
                if let Some(dialog) = &mut me.dialog
                    && let Over::Make { made, prompt: asked } = &mut dialog.over {
                        me.copy_prompt = *asked && !prompt.words().is_empty();
                        *made = Some(Made { name, key, prompt });
                        dialog.busy = false;
                    }
            }
            Ok(_) => {}
            Err(why) => dialogs::failed(me, |d| matches!(d, Over::Make { .. }), parts::said(&why)),
        },
        agents::Ask::Webhook { id, .. } | agents::Ask::Test(id) => hook_heard(me, &id, got),
    }
}

fn hook_heard(me: &mut State, id: &str, got: Result<Did, Trouble>) {
    if let Ok(Did::Webhook(agent, _)) = &got {
        put(me, agent.clone());
    }
    let saved = saved_url(me, id);
    let Some(dialog) = &mut me.dialog else { return };
    let Over::Webhook(hook) = &mut dialog.over else { return };
    if hook.id != id {
        return;
    }
    hook.going = None;
    dialog.busy = false;
    match got {
        Ok(Did::Webhook(_, secret)) => {
            // Started again with the secret it had, there is none to show; the one on show stays right.
            hook.secret = secret.or(hook.secret.take()).filter(|_| saved.is_some());
            me.typed.url = TextEdit::new(saved.as_deref().unwrap_or_default());
        }
        Ok(Did::Tested { ok, said }) => {
            let usual = if ok { "Your receiver took it." } else { "Your receiver didn't take it." };
            hook.said = Some((ok, said.unwrap_or_else(|| usual.into())));
        }
        Ok(_) => {}
        Err(why) => dialog.wrong = Some(parts::said(&why)),
    }
}

fn saved_url(me: &State, id: &str) -> Option<String> {
    me.agent(id)?.webhook.as_ref().map(|h| h.url.clone())
}

fn open_hook(s: &mut App, id: &str) {
    let hook = Hook {
        id: id.into(),
        secret: None,
        said: None,
        going: None,
    };
    dialogs::over(s, Over::Webhook(hook));
    let me = mine(s);
    me.typed.url = TextEdit::new(saved_url(me, id).unwrap_or_default());
}

fn hook_go(s: &mut App, going: Going) {
    let me = mine(s);
    let typed = me.typed.url.text.trim().to_owned();
    let Some(dialog) = me.dialog.as_mut().filter(|d| !d.busy) else { return };
    let Over::Webhook(hook) = &mut dialog.over else { return };
    let id = hook.id.clone();
    let ask = match going {
        Going::Save if typed.is_empty() => return,
        Going::Save | Going::Again => agents::Ask::Webhook { id, url: Some(typed) },
        Going::Remove => agents::Ask::Webhook { id, url: None },
        Going::Test => agents::Ask::Test(id),
    };
    hook.going = Some(going);
    hook.said = None;
    dialog.busy = true;
    dialog.wrong = None;
    s.send(Ask::Agent(ask).into());
}

fn make_go(s: &mut App) {
    let me = mine(s);
    let name = me.typed.name.text.trim().to_owned();
    let Some(dialog) = me.dialog.as_mut().filter(|d| !d.busy) else { return };
    if name.is_empty() {
        dialog.wrong = Some("Give it a name, as its messages show in your bots' chats.".into());
        return;
    }
    dialog.wrong = None;
    dialog.busy = true;
    let ask = agents::Ask::Make { name, send: true, bots: None };
    s.send(Ask::Agent(ask).into());
}

// Its row and its page

fn mark(t: &Theme, agent: &Agent) -> El {
    // A key goes by the name a person gave it, which is no app's.
    if agent.via == "key" { marks::monogram(t, &agent.name) } else { marks::app(t, &agent.name) }
}

fn manages(s: &App) -> bool {
    s.screens.connections.agents.last.as_ref().is_some_and(|a| a.manage)
}

fn used(cx: &Cx<App>, agent: &Agent) -> Option<String> {
    agent.used.map(|at| model::ago(at.0, cx.unix_ms()))
}

fn list_of(agent: &Agent) -> Option<Vec<BotId>> {
    agent.bots.as_ref().map(|all| all.iter().map(model::id_of).collect())
}

pub fn line(s: &App, cx: &Cx<App>, walk: &Walk, agent: &Agent) -> El {
    let t = theme::of(cx);
    let key = key(&Thing::Agent(agent.id.clone()));
    let wrong = model::webhook_trouble(agent).map(|(wrong, _)| wrong);
    let to = View::App(agent.id.clone());
    let press = |from: String| {
        let to = to.clone();
        move |s: &mut App, tx: &mut Tx| open(s, to.clone(), &from, tx)
    };
    let fix = wrong.is_some().then(|| {
        let from = format!("{key}.fix");
        rows::fix(cx, from.clone(), "Details", false, press(from))
    });
    let more = manages(s).then(|| {
        let (id, choose) = (agent.id.clone(), press(format!("{key}.more")));
        let hook = if agent.webhook.is_some() { "Webhook" } else { "Add a webhook" };
        rows::more(cx, &key, &agent.name, move |_| {
            let (one, two) = (id.clone(), id.clone());
            let leave = move |s: &mut App, _: &mut Tx| dialogs::over(s, Over::DropAgent(two.clone()));
            vec![
                vec![
                    Item::from(kit::item("Choose bots", choose.clone())),
                    kit::item(hook, move |s, _| open_hook(s, &one)).into(),
                ],
                vec![kit::item("Disconnect", leave).danger().into()],
            ]
        })
    });
    let line = Line {
        mark: Some(mark(t, agent)),
        name: agent.name.clone(),
        account: (agent.access == Access::Read).then(|| "Read only".into()),
        faces: rows::faces(s, cx, list_of(agent).as_deref()),
        word: Some((used(cx, agent).map_or("Not used yet".into(), |at| format!("Used {at}")), false)),
        wrong,
        fix,
        more,
        open: Some(Rc::new(press(key.clone()))),
        key,
        ..Line::default()
    };
    line.draw(s, cx, walk)
}

/// In the list's place while it can't be read: the rest of the sheet still works.
pub fn failed(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let why = s.screens.connections.agents.trouble.as_ref();
    let words = why.map_or(String::new(), |w| format!(" {}", parts::said(w)));
    let again = |s: &mut App| s.send(Ask::Show(super::What::Agents).into());
    let again = rows::fix(cx, "connections.agents.again".into(), "Try again", false, again);
    let words = rows::problem(t, &format!("Couldn't read this list.{words}"));
    let out = row().w_full().min_h(44.0).px(8.0).gap(12.0).items_center();
    out.child(words.grow(1.0).min_w(0.0)).child(again)
}

pub fn page(s: &App, cx: &Cx<App>, id: &str) -> Option<Page> {
    let t = theme::of(cx);
    let me = &s.screens.connections;
    let agent = me.agent(id)?;
    let manage = manages(s);
    let mut body = Vec::new();
    let via = if agent.via == "key" { "A key made here" } else { "A fleetd account" };
    body.push(rows::fact(t, "Signs in with", rows::value(t, via), None));
    let when = used(cx, agent).unwrap_or_else(|| "Not used yet".into());
    body.push(rows::fact(t, "Last used", rows::value(t, &when), None));

    let list = list_of(agent);
    let bots = if manage {
        let (one, two) = (agent.id.clone(), agent.id.clone());
        let pick = Bots {
            key: "connection.bots".into(),
            list: Rc::new(move |s| s.screens.connections.agent(&one).and_then(list_of)),
            give: Rc::new(move |s, bots| {
                let ask = agents::Ask::Bots { id: two.clone(), bots: bots.clone() };
                let of = |id: &BotId| link::calls::connections::BotRef {
                    machine: id.machine.clone(),
                    project: id.project.clone(),
                };
                let bots = bots.map(|all| all.iter().map(of).collect());
                change(s, &two, ask, |a| a.bots = bots);
            }),
            least: true,
        };
        wide_fact(t, "Bots", pick.picker(s, cx, false))
    } else {
        rows::fact(t, "Bots", rows::value(t, &model::picked(list.as_deref(), &s.bots)), None)
    };
    body.push(bots);

    let access = if manage {
        let id = agent.id.clone();
        let all = [(true, "Can send work"), (false, "Read only")];
        let pick = move |s: &mut App, send: bool| {
            let to = if send { Access::Send } else { Access::Read };
            let ask = agents::Ask::Access { id: id.clone(), send };
            change(s, &id, ask, |a| a.access = to);
        };
        let it = parts::choice(cx, "connection.access", "Access", &all, agent.access == Access::Send, pick);
        wide_fact(t, "Access", it)
    } else {
        let words = if agent.access == Access::Send { "Can send work" } else { "Read only" };
        rows::fact(t, "Access", rows::value(t, words), None)
    };
    body.push(access);

    let to = agent.id.clone();
    let press = move |s: &mut App| open_hook(s, &to);
    let label = if agent.webhook.is_some() { "Change" } else { "Add" };
    let hook = manage.then(|| rows::fix(cx, "connection.webhook".into(), label, false, press));
    body.push(match &agent.webhook {
        None => {
            let none = text("None").font(theme::md()).color(t.quiet);
            rows::fact(t, "Webhook", none, hook)
        }
        Some(it) => match model::webhook_trouble(agent) {
            None => rows::fact(t, "Webhook", rows::mono(t, &it.url), hook),
            Some((wrong, detail)) => {
                let whole = rows::trouble_whole(t, &wrong, Some(&detail));
                let value = col().w_full().gap(6.0).child(rows::mono(t, &it.url)).child(whole);
                rows::fact_tall(t, "Webhook", value, hook)
            }
        },
    });
    if let Some((_, Some(why))) = me.agent_changes.get(id) {
        let words = format!("That didn't save. {}", parts::said(why));
        body.push(rows::problem(t, &words).py(6.0));
    }
    let to = agent.id.clone();
    let press = move |s: &mut App| dialogs::over(s, Over::DropAgent(to.clone()));
    Some(Page {
        title: agent.name.clone(),
        mark: Some(mark(t, agent)),
        body: vec![col().w_full().children(body)],
        foot: manage.then(|| foot(leave(cx, "Disconnect", press), None)),
    })
}

// Adding one

fn address(s: &App) -> &str {
    s.screens.connections.agents.last.as_ref().map_or("", |a| &a.address)
}

fn claude_code(address: &str, key: Option<&str>) -> String {
    let line = format!("claude mcp add --transport http fleetd {address}");
    match key {
        Some(key) => format!("{line} --header \"Authorization: Bearer {key}\""),
        None => line,
    }
}

fn address_line(s: &App, cx: &Cx<App>) -> El {
    let t = theme::of(cx);
    let from = |s: &App| Some(address(s).to_owned());
    let line = rows::copy_line(s, cx, "connections.address", "Address", address(s), from);
    rows::named(t, "Address", line, None)
}

/// Claude, ChatGPT, Grok: each signs in with a fleetd account, from its own settings.
pub fn apps(s: &App, cx: &Cx<App>) -> Page {
    let t = theme::of(cx);
    let step = |app: &str, way: &str| {
        let name = text(app).font(theme::md().medium()).color(t.text).w(68.0).shrink_by(0.0);
        let way = text(way).font(theme::md()).color(t.quiet).wrap().min_w(0.0).shrink();
        let out = row().w_full().items_center().gap(10.0);
        out.child(marks::app(t, app)).child(name).child(way)
    };
    let steps = col().w_full().gap(8.0);
    let steps = steps
        .child(step("Claude", "Customize › Connectors › Add custom connector"))
        .child(step("ChatGPT", "Plugins › Add › Add custom MCP server"))
        .child(step("Grok", "grok.com/connectors › New Connector › Custom"));
    let line = claude_code(address(s), None);
    let from = |s: &App| Some(claude_code(address(s), None));
    let copy = rows::copy_line(s, cx, "connections.claude-code", "Claude Code", &line, from);
    let after = "Run it in a terminal, then /mcp in Claude Code to sign in.";
    let body = col().w_full().pt(2.0).gap(16.0);
    let body = body
        .child(address_line(s, cx))
        .child(rows::named(t, "Paste it in your app, then sign in", steps.pt(8.0), None))
        .child(rows::named(t, "Claude Code", copy, Some(after)));
    Page {
        title: "Connect Claude or ChatGPT".into(),
        mark: None,
        body: vec![body],
        foot: None,
    }
}

/// An agent of one's own: words that set it up, or a key.
pub fn agent(s: &App, cx: &Cx<App>) -> Page {
    let t = theme::of(cx);
    let way = |title: &str, words: &str, press: El| {
        let name = text(title).font(theme::md().medium()).color(t.text);
        let words = text(words).font(theme::md()).color(t.quiet).wrap();
        let out = col().w_frac(0.5).shrink().min_w(0.0).padding(14.0).gap(4.0).items_start();
        let out = out.radius(radius::MD).fill(t.inset).role("group").label(title);
        out.child(name).child(words.mb(8.0)).child(el_grow()).child(press)
    };
    let make = |prompt: bool| {
        move |s: &mut App| dialogs::over(s, Over::Make { prompt, made: None })
    };
    let one = kit::button(cx, "connections.make.prompt", "Copy setup prompt", Kind::Primary, make(true));
    let two = kit::button(cx, "connections.make.key", "Make a key", Kind::Secondary, make(false));
    let ways = row().w_full().items_stretch().gap(12.0);
    let ways = ways
        .child(way(
            "Setup prompt",
            "Paste it to an agent like Hermes or Grok Bot. It sets itself up and hears back.",
            one.into(),
        ))
        .child(way("Key", "For a script, or an agent you set up by hand.", two.into()));
    let body = col().w_full().pt(2.0).gap(16.0).child(address_line(s, cx)).child(ways);
    Page {
        title: "Connect your own agent".into(),
        mark: None,
        body: vec![body],
        foot: None,
    }
}

fn el_grow() -> El {
    rune::el().grow(1.0)
}

// Its dialogs

fn done(cx: &Cx<App>) -> El {
    main_button(cx, "Done", false, |s, _| dialogs::shut(s))
}

pub fn make(s: &App, cx: &Cx<App>, it: &Dialog, prompt: bool, made: Option<&Made>) -> El {
    let Some(made) = made else {
        let title = if prompt { "Copy setup prompt" } else { "Make a key" };
        let words = "It reaches every bot and can send work. Change that on its page.";
        let typed = &s.screens.connections.typed.name;
        let name = field(cx, "connections.make.name", "Name", typed, |s| &mut mine(s).typed.name);
        let name = name.placeholder(if prompt { "Hermes" } else { "deploy-script" });
        let name = name.autofocus().error(it.wrong.clone()).disabled(it.busy);
        let name = name.on_change(|s, _| {
            // The workspace takes no longer one.
            let name = &mut mine(s).typed.name;
            if name.text.chars().count() > 100 {
                *name = TextEdit::new(name.text.chars().take(100).collect::<String>());
            }
        });
        let label = match (it.busy, prompt) {
            (true, _) => "Making…",
            (_, true) => "Make and copy",
            _ => "Make key",
        };
        return frame(
            cx,
            title.into(),
            Some(words.into()),
            vec![name.on_submit(|s, _| make_go(s)).build()],
            vec![
                cancel(cx, "Cancel", it.busy),
                main_button(cx, label, it.busy, |s, _| make_go(s)),
            ],
        );
    };
    let t = theme::of(cx);
    let once = "Shown only now: copy it. Disconnect it in Connections to stop it.";
    if let Some(words) = made.prompt().filter(|_| prompt) {
        let lines = text(words).font(theme::xs().mono().lh(18.0)).color(t.text).wrap();
        let lines = col().w_full().px(12.0).py(10.0).child(lines.selectable(true));
        let shown = col().key("connections.prompt").w_full().h(220.0).radius(radius::MD);
        let shown = shown.fill(t.field_bg).border(1.0, t.field_border).label("Setup prompt");
        let shown = shown.scroll(rune::ScrollSpec::default()).child(lines);
        let copy = rows::copy_button(s, cx, COPY_PROMPT, "Copy prompt", |s| {
            dialogs::prompt(&s.screens.connections)
        });
        let title = format!("Setup prompt for {}", made.name);
        return frame(cx, title, Some(once.into()), vec![shown], vec![copy, done(cx)]);
    }
    let key_now = |s: &App| match &s.screens.connections.dialog.as_ref()?.over {
        Over::Make { made: Some(made), .. } => Some(made.key.words().to_owned()),
        _ => None,
    };
    let command = move |s: &App| Some(claude_code(address(s), Some(&key_now(s)?)));
    let key = rows::copy_line(s, cx, "connections.made.key", "Key", made.key.words(), key_now);
    let line = claude_code(address(s), Some(made.key.words()));
    let line = rows::copy_line(s, cx, "connections.made.command", "Claude Code", &line, command);
    let body = vec![rows::named(t, "Key", key, None), rows::named(t, "Claude Code", line, None)];
    frame(cx, format!("Key for {}", made.name), Some(once.into()), body, vec![done(cx)])
}

pub fn webhook(s: &App, cx: &Cx<App>, it: &Dialog, hook: &Hook) -> Option<El> {
    let t = theme::of(cx);
    let me = &s.screens.connections;
    let agent = me.agent(&hook.id)?;
    let now = agent.webhook.as_ref();
    let typed = me.typed.url.text.trim();
    let same = now.is_some_and(|h| h.url == typed);
    let changed = !typed.is_empty() && !same;
    let words = "fleetd posts here when a bot answers it, when work it sent is done or stopped, and when a bot waits on you.";
    let url = field(cx, "connections.webhook.url", "Address", &me.typed.url, |s| {
        &mut mine(s).typed.url
    });
    let url = url.mono().placeholder("https://").autofocus().disabled(it.busy);
    let url = url.error(it.wrong.clone()).on_submit(|s, _| hook_go(s, Going::Save));
    let mut body = vec![url.build()];
    if let Some(secret) = &hook.secret {
        let from = |s: &App| match &s.screens.connections.dialog.as_ref()?.over {
            Over::Webhook(hook) => Some(hook.secret.as_ref()?.words().to_owned()),
            _ => None,
        };
        let line =
            rows::copy_line(s, cx, "connections.webhook.secret", "Signing secret", secret.words(), from);
        let about = "Shown only now: copy it. Your receiver checks each event with it (Standard Webhooks).";
        body.push(rows::named(t, "Signing secret", line, Some(about)));
    }
    if let Some((ok, said)) = &hook.said {
        let tone = if *ok { Tone::Success } else { Tone::Danger };
        body.push(kit::said(t, said, theme::sm(), rows::ink(t, tone)).role("status"));
    } else if let Some((wrong, detail)) = model::webhook_trouble(agent).filter(|_| same) {
        body.push(rows::trouble_whole(t, &wrong, Some(&detail)));
    }
    let going = |of: Going| hook.going == Some(of);
    let press = |key: &str, label: &str, of: Going| -> El {
        let out = kit::button(cx, key.to_owned(), label, Kind::Secondary, move |s: &mut App| {
            hook_go(s, of);
        });
        out.disabled(it.busy).into()
    };
    let mut end = Vec::new();
    if now.is_some() {
        let label = if going(Going::Remove) { "Removing…" } else { "Remove" };
        let go = |s: &mut App| hook_go(s, Going::Remove);
        let key = "connections.webhook.remove";
        end.push(parts::words_button(cx, key, label, Tone::Quiet, !it.busy, go));
    }
    if same && now.is_some_and(|h| h.stopped.is_some()) {
        let label = if going(Going::Again) { "Starting…" } else { "Start again" };
        end.push(press("connections.webhook.start", label, Going::Again));
    }
    if same {
        let label = if going(Going::Test) { "Testing…" } else { "Test" };
        end.push(press("connections.webhook.test", label, Going::Test));
    }
    end.push(if changed {
        let label = if going(Going::Save) { "Saving…" } else { "Save" };
        main_button(cx, label, it.busy, |s, _| hook_go(s, Going::Save))
    } else {
        main_button(cx, "Done", it.busy, |s, _| dialogs::shut(s))
    });
    Some(frame(cx, format!("Webhook for {}", agent.name), Some(words.into()), body, end))
}

