//! An approval: a command, a site, a file, a click, a payment, or a call through a connection. Enter says yes, and once
//! more where a yes can't be taken back; Escape says no.

use std::time::{Duration, Instant};

use link::calls::approvals::call::Call;
use link::calls::approvals::hidden::{shell_word, unquoted};
use link::calls::approvals::words::{
    APPROVE_OFFLINE, Tone, Tried, machine, money, runs_on, sentence,
};
use link::calls::approvals::{About, Act, Action, Class, FileTool, Purchase, Run, State as Stands};
use rune::{Cx, El, Key, KeyEvent, Tx, TxHandler, col, row, text};

use super::frame::{self, Decide, More, Paper, Sign};
use super::say::Say;
use super::{card_key, google, keep_focus};
use crate::State;
use crate::kit::Kind;
use crate::theme;

/// "Yes" takes no press for this long after it shows: the second click of a double click lands on it.
const SETTLES: Duration = Duration::from_millis(400);

/// What each answer does, by button or by key.
#[derive(Clone)]
struct Ways {
    request: String,
    /// It asks once more, about this.
    twice: Option<String>,
    /// The exact command a yes names.
    confirmation: Option<String>,
}

impl Ways {
    fn yes(&self, s: &mut State, tx: &mut Tx) {
        let Some(twice) = &self.twice else {
            return self.answer(s, tx, true);
        };
        let own = s.cards.own(&self.request);
        if own.acting.is_none() && own.sent.is_none() {
            own.confirming = Some(twice.clone());
            own.asked = Some(Instant::now());
            own.failed = None;
            keep_focus(&self.request, tx);
        }
    }

    /// The second yes.
    fn sure(&self, s: &mut State, tx: &mut Tx) {
        let own = s.cards.own(&self.request);
        if own.confirming == self.twice && own.asked.is_none_or(|at| at.elapsed() >= SETTLES) {
            self.answer(s, tx, true);
        }
    }

    fn no(&self, s: &mut State, tx: &mut Tx) {
        self.answer(s, tx, false);
    }

    fn cancel(&self, s: &mut State, tx: &mut Tx) {
        s.cards.own(&self.request).confirming = None;
        keep_focus(&self.request, tx);
    }

    fn answer(&self, s: &mut State, tx: &mut Tx, yes: bool) {
        let tried = if yes { Tried::Approve } else { Tried::Deny };
        if !s.begin(&self.request, tried) {
            return;
        }
        keep_focus(&self.request, tx);
        s.act(Act::Answer {
            request: self.request.clone(),
            yes,
            confirmation: self.confirmation.clone().filter(|_| yes),
        });
    }

    fn press(
        &self,
        then: fn(&Self, &mut State, &mut Tx),
    ) -> impl Fn(&mut State, &mut Tx) + 'static {
        let ways = self.clone();
        move |s, tx| then(&ways, s, tx)
    }

    /// Enter and Escape on the card. A held key answers once, and Enter on a control does what the control does.
    fn key(&self, s: &mut State, ev: &KeyEvent, tx: &mut Tx) -> bool {
        let enter = ev.key == Key::Enter && tx.focused() == Some(card_key(&self.request).as_str());
        if !(enter || ev.key == Key::Escape) {
            return false;
        }
        let own = s.cards.own(&self.request);
        let busy = own.acting.is_some() || own.sent.is_some();
        if busy || tx.key_repeat() || !s.live() {
            return enter;
        }
        let own = s.cards.own(&self.request);
        let sure = own.confirming.is_some() && own.confirming == self.twice;
        let failed = own.failed.as_ref().map(|(tried, _)| *tried);
        match (enter, sure) {
            (true, true) => self.sure(s, tx),
            (true, false) if failed == Some(Tried::Approve) => self.answer(s, tx, true),
            (true, false) if failed == Some(Tried::Deny) => self.answer(s, tx, false),
            (true, false) => self.yes(s, tx),
            (false, true) => self.cancel(s, tx),
            (false, false) => self.no(s, tx),
        }
        true
    }
}

pub fn card(p: &Paper, cx: &mut Cx<State>) -> El {
    let on = computer(p);
    let ask = p.item.confirm(p.run, &on);
    let confirmation = p
        .run
        .and_then(|r| r.confirmation.as_ref())
        .map(|c| c.0.clone());
    let ways = Ways {
        request: p.request.into(),
        twice: ask
            .as_ref()
            .map(|_| confirmation.clone().unwrap_or_default()),
        confirmation,
    };
    let decide = answers(p, &on, ask, &ways, cx);
    let notes = notes(p);
    let parts = if let About::Google { ask, input, .. } = &p.item.about {
        let toggle = toggle(p, "Everything it sends", "Everything it sends");
        let mut parts = vec![google::head(p, ask, cx)];
        parts.extend(notes);
        parts.push(google::sheet(p, ask));
        parts.push(p.foot(decide, None, Some(toggle)));
        if p.own.more {
            parts.push(whole(p, input));
        }
        parts
    } else {
        ordinary(p, &on, notes, decide, cx)
    };
    let open = p.open;
    p.page("Command to approve", parts, move |s, ev, tx| {
        open && ways.key(s, ev, tx)
    })
}

/// The name of the computer it runs on.
fn computer(p: &Paper) -> String {
    let named = |id: &str| machine(&p.s.cards.machines, id).to_string();
    match &p.item.about {
        About::Command(c) => {
            let name = named(&c.machine);
            p.run.map_or(name.clone(), |run| runs_on(run, &name))
        }
        About::Site { machine, .. } | About::Tool { machine, .. } => named(machine),
        _ => "the machine".into(),
    }
}

fn answers(
    p: &Paper,
    on: &str,
    ask: Option<(String, &'static str)>,
    ways: &Ways,
    cx: &Cx<State>,
) -> Decide {
    if !p.open {
        let refused = p
            .item
            .refused()
            .filter(|_| p.stays && p.now.state == Stands::Denied);
        return match refused {
            Some(words) => Decide::only(None, words),
            None => Decide::over(&p.went),
        };
    }
    if !p.live {
        return Decide::only(None, APPROVE_OFFLINE);
    }
    let off = !p.free();
    if let Some((question, yes)) = ask.filter(|_| p.own.confirming == ways.twice) {
        return Decide {
            answers: vec![
                p.button(cx, "sure", yes, Kind::Danger, off, ways.press(Ways::sure)),
                p.button(
                    cx,
                    "cancel",
                    "Cancel",
                    Kind::Quiet,
                    off,
                    ways.press(Ways::cancel),
                ),
            ],
            words: Some((Some(Tone::Danger), question)),
        };
    }
    let (yes, no) = p.item.buttons(&p.now);
    let failed = p.failure(on);
    let tried = failed.as_ref().map(|(tried, ..)| *tried);
    let again = |yes: bool| {
        let ways = ways.clone();
        move |s: &mut State, tx: &mut Tx| ways.answer(s, tx, yes)
    };
    let yes = if tried == Some(Tried::Approve) {
        p.button(cx, "yes-again", "Retry", Kind::Primary, off, again(true))
    } else {
        let kind = if p.item.blocked() {
            Kind::Danger
        } else {
            Kind::Primary
        };
        p.button(cx, "yes", yes, kind, off, ways.press(Ways::yes))
    };
    let no = if tried == Some(Tried::Deny) {
        p.button(cx, "no-again", "Retry", Kind::Quiet, off, again(false))
    } else {
        p.button(cx, "no", no, Kind::Quiet, off, ways.press(Ways::no))
    };
    let words = if off {
        Some((None, "Sending…".into()))
    } else {
        failed.map(|(_, words, _)| (Some(Tone::Danger), words))
    };
    Decide {
        answers: vec![yes, no],
        words,
    }
}

/// What the safety check said, characters that hide, and why it is open again or didn't run.
fn notes(p: &Paper) -> Vec<El> {
    let mut all: Vec<El> = p.hidden(&[]).into_iter().collect();
    if let Some(checker) = &p.item.checker {
        let tone = (checker.blocked && p.open).then_some(Tone::Danger);
        let words = if checker.blocked {
            format!("The safety check refused it: {}", sentence(&checker.reason))
        } else {
            format!("The safety check asks you: {}", checker.reason)
        };
        all.push(p.note(tone, |s| {
            s.prose(&words);
        }));
    }
    all.extend(p.hubs_note(p.open.then_some(Tone::Warning)));
    all
}

/// The line that opens what runs or goes out, whole.
fn toggle(p: &Paper, show: &'static str, hide: &'static str) -> More {
    let request = p.request.to_string();
    More {
        words: if p.own.more { hide } else { show },
        open: Some(p.own.more),
        off: false,
        press: TxHandler::new(move |s: &mut State, _: &mut Tx| {
            let own = s.cards.own(&request);
            own.more = !own.more;
        }),
    }
}

fn whole(p: &Paper, input: &str) -> El {
    p.block("whole", |s| {
        s.marks(input, true);
    })
}

/// What an ask is about: its sentence, its sheet, what fleetd knows of it, and what opens behind it.
struct Told<'a> {
    wants: Box<dyn FnOnce(&mut Say) + 'a>,
    sign: Option<Sign>,
    sheet: Vec<El>,
    facts: Option<El>,
    /// The toggle's words, shut and open, and what it opens.
    behind: Option<(&'static str, &'static str, Vec<El>)>,
}

const COMMAND: (&str, &str) = ("Show command", "Hide command");
const DETAILS: (&str, &str) = ("Show details", "Hide details");

fn ordinary(p: &Paper, on: &str, notes: Vec<El>, decide: Decide, cx: &mut Cx<State>) -> Vec<El> {
    let told = told(p, on);
    let sign = if p.item.blocked() {
        Some(Sign::Blocked)
    } else {
        told.sign
    };
    let mut about = told.sheet;
    about.extend(notes);
    about.extend(told.facts);
    let (words, behind) = match told.behind {
        Some((show, hide, behind)) => (Some((show, hide)), behind),
        None => (None, Vec::new()),
    };
    let mut parts = vec![
        p.head(cx, told.wants),
        p.sheet(sign, None, about, None),
        p.foot(
            decide,
            None,
            words.map(|(show, hide)| toggle(p, show, hide)),
        ),
    ];
    // What it wrote as it ran: with the command, so a card that stays where it was answered never grows by itself.
    let output = (p.now.output.as_deref()).filter(|o| !o.trim().is_empty());
    if p.own.more {
        parts.extend(behind);
    }
    if let Some(output) = output.filter(|_| p.own.more || !p.stays) {
        parts.push(p.block("output", |s| {
            s.own(output);
        }));
    }
    parts
}

fn told<'a>(p: &'a Paper, on: &'a str) -> Told<'a> {
    let verb = if p.open { "wants" } else { "asked" };
    let to = move |what: &'static str| -> Box<dyn FnOnce(&mut Say) + 'a> {
        Box::new(move |s| {
            s.own(verb).own(" to ").own(what).own(" on ").name(on);
        })
    };
    match &p.item.about {
        About::Command(command) => {
            let run = p.run.unwrap_or(&command.run);
            Told {
                wants: to("run a command"),
                sign: Some(match run.class {
                    // A newer hub's class this app doesn't know: the most careful one.
                    Class::Irreversible | Class::Other(_) => Sign::Undo,
                    Class::Money => Sign::Money,
                    Class::Credential => Sign::Secret,
                }),
                sheet: p.said(&run.reason, true),
                facts: runs(p, run),
                behind: Some((COMMAND.0, COMMAND.1, command_whole(p, run))),
            }
        }
        About::Click {
            click,
            screenshot,
            input,
        } => {
            let mut sheet: Vec<El> = (screenshot.as_deref())
                .map(|id| super::shot::picture(p, id))
                .into_iter()
                .collect();
            sheet.push(p.title(frame::title(), |s| {
                s.own("“").marks(&unquoted(&click.button), false).own("”");
            }));
            let does = click.does.trim();
            if !does.is_empty() {
                sheet.push(p.line(theme::body(), |s| {
                    s.own("“").prose(&unquoted(does)).own("”");
                }));
            }
            Told {
                wants: Box::new(move |s| {
                    s.own(verb).own(" to click a button on ").quote(&click.site);
                }),
                sign: Some(Sign::Click),
                sheet,
                facts: None,
                behind: Some((DETAILS.0, DETAILS.1, vec![whole(p, input)])),
            }
        }
        About::Call {
            tool,
            server,
            account,
            action,
            call,
            input,
        } => Told {
            wants: Box::new(move |s| {
                s.own(verb).own(" to use ").mono(tool);
                match account {
                    Some(account) => s.own(" as ").name(account),
                    None => s.own(" on ").name(server),
                };
            }),
            sign: Some(match action {
                Action::Send => Sign::Send,
                Action::Delete => Sign::Undo,
                Action::Share => Sign::Access,
                Action::Spend => Sign::Money,
                _ => Sign::Write,
            }),
            sheet: sends(p, call),
            facts: None,
            behind: Some((
                "Everything it sends",
                "Everything it sends",
                vec![whole(p, input)],
            )),
        },
        About::Purchase(purchase) => Told {
            wants: Box::new(move |s| {
                (s.own(verb).own(" to pay ").quote(&purchase.shop.name))
                    .own(" on ")
                    .name(&purchase.shop.domain);
            }),
            sign: Some(Sign::Money),
            sheet: bill(p, purchase),
            facts: purchase.card.label.as_ref().map(|label| {
                p.facts(|s| {
                    s.own("Paid with ").exact(label, false);
                })
            }),
            behind: None,
        },
        About::Fill(field) => Told {
            wants: Box::new(move |s| {
                (s.own(verb).own(" to fill in your ").quote(&field.label))
                    .own(" on ")
                    .name(&field.domain);
            }),
            sign: Some(Sign::Secret),
            sheet: p.said(&field.why, false),
            facts: Some(p.facts(|s| {
                s.own("Comes from 1Password and stays out of the chat");
            })),
            behind: None,
        },
        About::Site {
            site, whole: all, ..
        } => Told {
            wants: to("open a site"),
            sign: Some(Sign::Site),
            sheet: vec![p.title(frame::code_title(), |s| {
                s.exact(site, true);
            })],
            facts: Some(p.facts(|s| {
                s.own("If allowed, it can open this site from now on");
            })),
            behind: Some((DETAILS.0, DETAILS.1, vec![whole(p, all)])),
        },
        About::Tool { tool, .. } => {
            let behind = vec![whole(p, &tool.whole)];
            match &tool.kind {
                FileTool::Command { why } => Told {
                    wants: to("run a command"),
                    sign: Some(Sign::Once),
                    sheet: match why {
                        Some(why) => p.said(why, true),
                        None => vec![plain(p, "It didn't say what this does")],
                    },
                    facts: None,
                    behind: Some((COMMAND.0, COMMAND.1, behind)),
                },
                FileTool::File(path) => {
                    let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
                    let folder = if folder.is_empty() {
                        &path[..1.min(path.len())]
                    } else {
                        folder
                    };
                    Told {
                        wants: to("change a file"),
                        sign: Some(Sign::Write),
                        sheet: vec![p.title(frame::code_title(), |s| {
                            s.exact(name, true);
                        })],
                        facts: Some(p.facts(|s| {
                            s.own("In ").mono(folder);
                        })),
                        behind: Some((DETAILS.0, DETAILS.1, behind)),
                    }
                }
                FileTool::Other => Told {
                    wants: Box::new(move |s| {
                        (s.own(verb).own(" to use ").mono(&tool.name))
                            .own(" on ")
                            .name(on);
                    }),
                    sign: Some(Sign::Write),
                    sheet: vec![p.title(frame::code_title(), |s| {
                        p.long(s, "summary", &tool.summary, false);
                    })],
                    facts: None,
                    behind: Some((DETAILS.0, DETAILS.1, behind)),
                },
            }
        }
        _ => Told {
            wants: Box::new(move |s| {
                s.own(if verb == "wants" {
                    "needs your OK"
                } else {
                    "asked for your OK"
                });
            }),
            sign: None,
            sheet: vec![plain(p, "It didn't say what for")],
            facts: None,
            behind: None,
        },
    }
}

fn plain(p: &Paper, words: &str) -> El {
    p.title(frame::title(), |s| {
        s.own(words);
    })
}

/// Where a command runs, and with which of the stored secrets.
fn runs(p: &Paper, run: &Run) -> Option<El> {
    if run.cwd.is_none() && run.secrets.is_empty() {
        return None;
    }
    Some(p.facts(|s| {
        match &run.cwd {
            Some(cwd) => s.own("Runs in ").mono(cwd),
            None => s.own("Runs"),
        };
        for (i, (key, name)) in run.secrets.iter().enumerate() {
            s.own(if i == 0 { " with the secret " } else { " and " });
            s.mono(key).own(" as ").mono(name);
        }
    }))
}

/// The command exactly as it runs. Each word is isolated, so a right-to-left one can't swap the order its neighbours
/// read in.
fn command_whole(p: &Paper, run: &Run) -> Vec<El> {
    let command = p.block("whole", |s| {
        for (i, word) in run.argv.iter().enumerate() {
            s.own(if i == 0 { "" } else { " " });
            s.exact_lines(&shell_word(word), true, true);
        }
    });
    let minutes = run.timeout_sec.div_ceil(60);
    let stops = p.facts(|s| {
        s.own(&format!("Stops after {minutes} min"));
    });
    vec![command, stops]
}

/// What a call to another connection's tool sends: whom it goes to, its title and text, and the rest by name.
fn sends(p: &Paper, call: &Call) -> Vec<El> {
    let mut all = Vec::new();
    if !call.to.is_empty() {
        all.push(
            col()
                .w_full()
                .gap(2.0)
                .children(call.to.iter().map(|(word, values)| {
                    p.line(theme::md(), |s| {
                        s.quiet(|s| {
                            s.own(word).own(" ");
                        });
                        for (i, value) in values.iter().enumerate() {
                            s.own(if i == 0 { "" } else { ", " }).exact(value, false);
                        }
                    })
                })),
        );
    }
    if let Some(title) = &call.title {
        all.push(p.title(frame::title(), |s| p.long(s, "title", title, false)));
    }
    if let Some(words) = &call.text {
        all.push(p.line(theme::body(), |s| p.long(s, "text", words, true)));
    }
    if !call.rest.is_empty() || call.more > 0 {
        let style = if call.title.is_none() && call.text.is_none() {
            theme::body().lh(24.0)
        } else {
            theme::md()
        };
        let mut rest: Vec<El> = (call.rest.iter())
            .map(|(name, value)| {
                p.line(style.clone(), |s| {
                    s.quiet(|s| {
                        s.exact(&spoken(name), false).own(" ");
                    })
                    .exact(value, false);
                })
            })
            .collect();
        if call.more > 0 {
            let words = if call.rest.is_empty() && call.to.is_empty() {
                "Too much to show here".into()
            } else {
                format!("and {} more", call.more)
            };
            rest.push(text(words).font(style).color(p.t.quiet));
        }
        let rest = rest.into_iter().map(|el| el.max_w_full());
        all.push(row().w_full().flex_wrap().gaps(2.0, 16.0).children(rest));
    }
    all
}

/// "due_date" as "Due date".
fn spoken(name: &str) -> String {
    let mut chars = name.chars();
    let first: String = chars
        .next()
        .into_iter()
        .flat_map(char::to_uppercase)
        .collect();
    format!("{first}{}", chars.as_str().replace('_', " "))
}

/// The sum, and what it buys.
fn bill(p: &Paper, purchase: &Purchase) -> Vec<El> {
    let sum = p.title(frame::figure(), |s| {
        s.own(&money(&purchase.total.amount, &purchase.total.currency));
    });
    let items = purchase.items.iter().map(|item| {
        let name = p.line(theme::md(), |s| {
            if let Some(count) = item.quantity.filter(|q| *q != 1.0) {
                s.own(&format!("{count} × "));
            }
            s.exact(&item.name, false);
        });
        row()
            .w_full()
            .gap(16.0)
            .child(name.grow(1.0).min_w(0.0))
            .children(item.amount.as_ref().map(|amount| {
                p.line(theme::md(), |s| {
                    s.own(&money(amount, &purchase.total.currency));
                })
            }))
    });
    vec![sum, col().w_full().children(items)]
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_field_of_a_call_reads_as_words() {
        assert_eq!(super::spoken("due_date"), "Due date");
        assert_eq!(super::spoken(""), "");
    }
}
