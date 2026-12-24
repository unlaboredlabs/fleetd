//! A sign-in an agent needs: the site's own login on the card, and the form behind "Other ways" with 1Password and the
//! login's authenticator secret. What is typed leaves only sealed to the workspace's key.

use link::calls::approvals::hidden::unquoted;
use link::calls::approvals::login::{Login, Typed, asks, authenticator_problem, code_only};
use link::calls::approvals::words::{NO_SEAL_TO, SAVE_OFFLINE, Tone, Tried, boxes};
use link::calls::approvals::{About, Act, Field, Found, Picker, SignInField, State as Stands};
use link::model::Message;
use link::seal::Secret;
use rune::{Cx, El, Key, TextEdit, Tx, TxHandler, col, row, text};

use super::frame::{Aside, Decide, Line, More, Paper, tint};
use super::own::{Form, Own};
use super::say::Say;
use super::secret::GIVEN;
use super::{card_key, keep_focus};
use crate::State;
use crate::icons::{self, icon};
use crate::kit::{self, Kind};
use crate::theme::{self, Weight, radius};

const PICK_NOTE: &str = "Choosing a login saves it to the team vault and signs you in.";
const CONNECT_NOTE: &str = "Paste a 1Password service account token that can read only the vault you want to share with fleetd.";
const SERVICE_ACCOUNTS: &str =
    "https://start.1password.com/developer-tools/infrastructure-secrets/serviceaccount/";
const DIALOG: &str = "card-ways";

fn words(field: &SignInField) -> &'static str {
    match field {
        SignInField::Username => "Email or username",
        SignInField::Password => "Password",
        _ => "Code",
    }
}

fn part(field: &SignInField) -> &'static str {
    match field {
        SignInField::Username => "username",
        SignInField::Password => "password",
        _ => "otp",
    }
}

/// What the card and its form need of the ask, to answer it.
#[derive(Clone)]
struct Ways {
    request: String,
    asks: &'static [SignInField],
    code: bool,
    site: String,
    seal_to: Option<String>,
}

fn typed(own: &Own) -> Typed<'_> {
    Typed {
        username: &own.username.text,
        password: &own.password.text,
        otp: &own.otp.text,
        totp: "",
    }
}

fn typed_there(form: &Form) -> Typed<'_> {
    Typed {
        username: &form.username.text,
        password: &form.password.text,
        otp: &form.otp.text,
        totp: &form.totp.text,
    }
}

impl Ways {
    fn of(request: &str, field: &Field, fields: &[SignInField], seal_to: &Option<String>) -> Self {
        Self {
            request: request.into(),
            asks: asks(fields),
            code: code_only(fields),
            site: field.domain.clone(),
            seal_to: seal_to.clone(),
        }
    }

    /// Sends what is typed, on the card or in its form.
    fn give(&self, s: &mut State, tx: &mut Tx, form: bool) {
        let Some(seal_to) = self.seal_to.clone() else {
            return;
        };
        let (keep, ready) = if form {
            let form = &s.cards.form;
            (form.keep, typed_there(form).ready(self.asks))
        } else {
            let own = s.cards.own(&self.request);
            (own.keep, typed(own).ready(self.asks))
        };
        if !ready || !s.begin(&self.request, Tried::Fill) {
            return;
        }
        s.cards.own(&self.request).from_form = form;
        let typed = if form {
            typed_there(&s.cards.form)
        } else {
            keep_focus(&self.request, tx);
            typed(s.cards.own(&self.request))
        };
        let act = Act::SignIn {
            request: self.request.clone(),
            seal_to,
            login: Login::typed(self.asks, typed),
            save: typed.saves(self.asks, keep),
        };
        s.act(act);
    }

    /// The login 1Password gave, with the code its site asks for besides.
    fn give_code(&self, s: &mut State) {
        let (Some(Picker::Code { item, .. }), Some(seal_to)) =
            (&s.cards.form.picker, &self.seal_to)
        else {
            return;
        };
        let code = s.cards.form.code.text.as_str();
        if code.trim().is_empty() {
            return;
        }
        let act = Act::SignIn {
            request: self.request.clone(),
            seal_to: seal_to.clone(),
            login: Login::picked(item, Some(code)),
            save: false,
        };
        if s.begin(&self.request, Tried::Fill) {
            s.cards.own(&self.request).from_form = true;
            s.act(act);
        }
    }

    /// Ends it for good, nothing filled: the agent that asked hears it was dismissed.
    fn dismiss(&self, s: &mut State, tx: &mut Tx) {
        if s.begin(&self.request, Tried::Dismiss) {
            keep_focus(&self.request, tx);
            s.act(Act::End {
                request: self.request.clone(),
            });
        }
    }

    fn press(
        &self,
        then: fn(&Self, &mut State, &mut Tx),
    ) -> impl Fn(&mut State, &mut Tx) + 'static {
        let ways = self.clone();
        move |s, tx| then(&ways, s, tx)
    }
}

pub fn card(p: &Paper, cx: &mut Cx<State>) -> El {
    let About::SignIn {
        field,
        asks,
        seal_to,
    } = &p.item.about
    else {
        return col();
    };
    let ways = Ways::of(p.request, field, asks, seal_to);
    let can = p.free() && seal_to.is_some();
    let head = p.head(cx, |s| {
        if ways.code {
            s.own("needs the code ").quote(&field.site).own(" sent you");
        } else {
            s.own("needs you to sign in to ").quote(&field.site);
        }
    });
    let mut about = p.said(&field.why, false);
    about.extend(p.hidden(&[]));
    about.extend(p.hubs_note(None));
    let sheet = p.sheet(
        None,
        Some(p.address(&field.domain)),
        about,
        Some(lines(p, &ways, can)),
    );

    let aside = (!ways.code && p.open && p.own.acting.is_none()).then(|| {
        let id = p.request.to_string();
        Aside::Choice(
            kit::check(
                cx,
                p.key("keep"),
                "Save to Vault",
                None,
                p.own.keep,
                !can,
                move |s: &mut State, _: &mut Tx| {
                    let own = s.cards.own(&id);
                    own.keep = !own.keep;
                },
            )
            .items_center(),
        )
    });
    let id = p.request.to_string();
    let more = p.open.then(|| More {
        words: "Other ways",
        open: None,
        off: !can,
        press: TxHandler::new(move |s: &mut State, _: &mut Tx| {
            s.cards.form = Form::open(&id);
        }),
    });
    let foot = p.foot(decide(p, cx, &ways, can), aside, more);
    let label = field.label.clone();
    p.page(&label, vec![head, sheet, foot], move |s, ev, tx| {
        let here = ev.key == Key::Enter && tx.focused() == Some(card_key(&ways.request).as_str());
        let own = s.cards.own(&ways.request);
        match own.failed.as_ref().map(|(tried, _)| *tried) {
            Some(tried) if here && !tx.key_repeat() => {
                if tried == Tried::Dismiss {
                    ways.dismiss(s, tx);
                } else if !own.from_form {
                    ways.give(s, tx, false);
                }
                true
            }
            _ => false,
        }
    })
}

/// The site's fields side by side, or one over the other where they don't fit.
fn lines(p: &Paper, ways: &Ways, can: bool) -> El {
    let beside = p.wide >= 200.0 * ways.asks.len() as f32;
    let parts = ways.asks.iter().enumerate().map(|(i, field)| {
        let at = field.clone();
        let id = p.request.to_string();
        let line = Line {
            part: part(field),
            label: words(field),
            place: match (p.open, &p.now.state) {
                (true, _) => words(field),
                (false, Stands::Stored) => GIVEN,
                _ => "",
            },
            edit: match field {
                SignInField::Username => &p.own.username,
                SignInField::Password => &p.own.password,
                _ => &p.own.otp,
            },
            sets: None,
            high: 44.0,
        }
        .build(
            p,
            move |s| {
                let own = s.cards.own(&id);
                match at {
                    SignInField::Username => &mut own.username,
                    SignInField::Password => &mut own.password,
                    _ => &mut own.otp,
                }
            },
            can.then(|| ways.press(|ways, s, tx| ways.give(s, tx, false))),
        );
        let cell = if beside {
            row().grow(1.0).min_w(0.0)
        } else {
            row().w_full()
        };
        cell.children((i > 0 && beside).then(|| rune::el().w(1.0).h(44.0).fill(p.t.raised)))
            .child(rune::el().grow(1.0).min_w(0.0).child(line))
    });
    let all = if beside { row() } else { col() };
    all.w_full().fill(tint(p.t)).children(parts)
}

fn decide(p: &Paper, cx: &Cx<State>, ways: &Ways, can: bool) -> Decide {
    if !p.open {
        return Decide::over(&p.went);
    }
    if !p.live {
        return Decide::only(None, SAVE_OFFLINE);
    }
    if ways.seal_to.is_none() {
        return Decide::only(Some(Tone::Warning), NO_SEAL_TO);
    }
    let form = p.s.cards.form.is_for(p.request);
    let failed = p.failure("the agent's machine").filter(|_| !form);
    let tried = failed.as_ref().map(|(tried, ..)| *tried);
    let ready = typed(p.own).ready(ways.asks);
    let again = tried.is_some_and(|t| t != Tried::Dismiss) && ready && !p.own.from_form;
    let yes = match (again, ways.code) {
        (true, _) => "Retry",
        (_, true) => "Fill it in",
        (_, false) => "Sign in",
    };
    let no = if tried == Some(Tried::Dismiss) {
        "Retry"
    } else {
        "Dismiss"
    };
    let answers = vec![
        p.button(
            cx,
            "yes",
            yes,
            Kind::Primary,
            !can || !ready,
            ways.press(|ways, s, tx| ways.give(s, tx, false)),
        ),
        p.button(cx, "no", no, Kind::Quiet, !can, ways.press(Ways::dismiss)),
    ];
    let words = match p.own.acting {
        Some(Tried::Dismiss) => Some((None, "Dismissing…".into())),
        Some(_) => Some((None, "Signing in…".into())),
        None => failed.map(|(_, words, _)| (Some(Tone::Danger), words)),
    };
    Decide { answers, words }
}

/// The form a sign-in card opened, over the whole window.
pub fn other_ways(s: &State, cx: &mut Cx<State>) -> Option<El> {
    let request = s.cards.form.request.as_deref()?;
    let item = |m: &Message| m.card.as_deref().filter(|c| c.request == request).cloned();
    let item = s.messages.iter().rev().find_map(item)?;
    let About::SignIn {
        field,
        asks,
        seal_to,
    } = &item.about
    else {
        return None;
    };
    let ways = Ways::of(request, field, asks, seal_to);
    let own = s.cards.own.get(request).unwrap_or(&s.cards.blank);
    let form = &s.cards.form;
    let t = theme::of(cx);
    let busy = own.acting.is_some();
    let picking = !matches!(
        form.picker,
        None | Some(Picker::Code { .. } | Picker::Filling)
    );

    let mut site = Say::new(t, theme::md(), t.text, false);
    site.mono(&field.domain);
    let mut why = Say::new(t, theme::md(), t.quiet, false);
    why.own("“")
        .marks(&unquoted(field.why.trim()), false)
        .own("”");
    let about = col()
        .w_full()
        .gap(4.0)
        .mt(-6.0)
        .child(
            row()
                .items_center()
                .gap(6.0)
                .child(icon(&icons::LOCK, 13.0, t.quiet))
                .child(site.build().grow(1.0).min_w(0.0)),
        )
        .child(why.build());

    let quiet = |words: &str| {
        text(words.to_string())
            .font(theme::sm())
            .color(t.quiet)
            .wrap()
    };
    let mut body = vec![about];
    match &form.picker {
        Some(Picker::Searching) => body.push(quiet("Searching 1Password…")),
        Some(Picker::Connecting) => body.push(quiet("Connecting…")),
        Some(Picker::Importing) => body.push(quiet("Importing…")),
        Some(Picker::Failed(why)) => body.push(quiet(why).color(t.danger).role("alert")),
        Some(Picker::Connect { problem }) => body.extend(connect(s, cx, &ways, *problem)),
        Some(Picker::Choose(found)) => {
            body.push(if found.is_empty() {
                let mut say = Say::new(t, theme::sm(), t.quiet, false);
                (say.own("No logins found for ").exact(&field.domain, true)).own(" in 1Password.");
                say.build()
            } else {
                quiet(PICK_NOTE)
            });
            body.extend(found.iter().map(|login| pick(t, &ways, login)));
        }
        None | Some(Picker::Code { .. } | Picker::Filling) => {
            body.extend(by_hand(s, cx, &ways, own, busy));
        }
    }

    let foot = if picking {
        let off = matches!(form.picker, Some(Picker::Importing | Picker::Connecting));
        vec![by_hand_button(cx, off)]
    } else {
        let ready = match &form.picker {
            Some(_) => !form.code.text.trim().is_empty(),
            None => typed_there(form).ready(ways.asks),
        };
        vec![
            text("The agent never sees what you type.")
                .font(theme::xs())
                .color(t.quiet)
                .wrap()
                .grow(1.0)
                .self_center(),
            kit::button(
                cx,
                "card-ways-submit",
                if busy { "Filling in…" } else { "Submit" },
                Kind::Primary,
                ways.press(submit),
            )
            .disabled(!ready || busy)
            .build(),
        ]
    };
    let title = if ways.code { "Code for" } else { "Sign in to" };
    Some(kit::dialog(
        cx,
        DIALOG,
        kit::Dialog {
            title: format!("{title} “{}”", unquoted(&field.site)),
            words: None,
            body,
            foot,
            width: 440.0,
        },
        |s: &mut State, tx: &mut Tx| {
            // The login is on its way into the vault: what becomes of it shows here.
            if s.cards.form.picker != Some(Picker::Importing)
                && let Some(request) = std::mem::take(&mut s.cards.form).request
            {
                keep_focus(&request, tx);
            }
        },
    ))
}

fn submit(ways: &Ways, s: &mut State, tx: &mut Tx) {
    match s.cards.form.picker {
        None => ways.give(s, tx, true),
        _ => ways.give_code(s),
    }
}

fn by_hand_button(cx: &Cx<State>, off: bool) -> El {
    let back = |s: &mut State, _: &mut Tx| {
        s.cards.form.picker = None;
        s.cards.form.token = TextEdit::new("").secure();
    };
    kit::button(cx, "card-ways-hand", "Enter by hand", Kind::Ghost, back)
        .disabled(off)
        .build()
}

/// The fields themselves; after a login from 1Password, only its site's code.
fn by_hand(s: &State, cx: &Cx<State>, ways: &Ways, own: &Own, busy: bool) -> Vec<El> {
    let (t, form) = (theme::of(cx), &s.cards.form);
    let mut all = Vec::new();
    if let Some(picker) = &form.picker {
        if let Picker::Code { title, .. } = picker {
            let mut say = Say::new(t, theme::sm(), t.text, false);
            (say.own("Saved ").exact(title, false))
                .own(" to the team vault. Enter the code to sign in.");
            all.push(say.build());
        }
        all.push(
            kit::field::field(cx, "card-ways-code", "Code", &form.code, |s| {
                &mut s.cards.form.code
            })
            .autofocus()
            .disabled(busy)
            .on_submit(ways.press(submit))
            .build(),
        );
        all.push(row().child(by_hand_button(cx, busy)));
    } else {
        if !ways.code {
            let ways = ways.clone();
            all.push(
                row().child(
                    kit::button(
                        cx,
                        "card-ways-pick",
                        "Pick from 1Password",
                        Kind::Secondary,
                        move |s: &mut State, _: &mut Tx| {
                            s.cards.form.picker = Some(Picker::Searching);
                            s.act(Act::Search {
                                request: ways.request.clone(),
                                site: ways.site.clone(),
                            });
                        },
                    )
                    .tall()
                    .icon(&icons::KEY_ROUND)
                    .disabled(busy)
                    .build(),
                ),
            );
        }
        for (i, field) in ways.asks.iter().enumerate() {
            all.push(input(cx, ways, form, field, i == 0, busy));
        }
        if ways.asks.contains(&SignInField::Otp) {
            all.push(
                kit::field::field(
                    cx,
                    "card-ways-totp",
                    "Authenticator secret (optional)",
                    &form.totp,
                    |s| &mut s.cards.form.totp,
                )
                .describe(if ways.code {
                    "The site's setup key or otpauth:// link, instead of a code. fleetd then fills the codes itself."
                } else {
                    "The site's setup key or otpauth:// link. fleetd then fills the codes itself."
                })
                .error(authenticator_problem(&form.totp.text))
                .disabled(busy)
                .on_submit(ways.press(submit))
                .build(),
            );
        }
        if !ways.code {
            all.push(row().child(kit::check(
                cx,
                "card-ways-keep",
                "Securely save to Vault",
                None,
                form.keep,
                busy,
                |s: &mut State, _: &mut Tx| s.cards.form.keep = !s.cards.form.keep,
            )));
        }
    }
    let failed = (own.failed.as_ref()).map(|(tried, code)| {
        link::calls::approvals::words::failure(*tried, code, "the agent's machine").0
    });
    all.extend(failed.map(|words| {
        text(words)
            .font(theme::sm())
            .color(t.danger)
            .role("alert")
            .wrap()
    }));
    all
}

fn input(
    cx: &Cx<State>,
    ways: &Ways,
    form: &Form,
    field: &SignInField,
    first: bool,
    busy: bool,
) -> El {
    let sends = ways.press(submit);
    let label = words(field);
    let mut line = match field {
        SignInField::Username => {
            kit::field::field(cx, "card-ways-username", label, &form.username, |s| {
                &mut s.cards.form.username
            })
        }
        SignInField::Password => {
            kit::field::field(cx, "card-ways-password", label, &form.password, |s| {
                &mut s.cards.form.password
            })
        }
        _ => kit::field::field(cx, "card-ways-otp", label, &form.otp, |s| {
            &mut s.cards.form.otp
        }),
    }
    .disabled(busy)
    .on_submit(sends);
    if first {
        line = line.autofocus();
    }
    if *field != SignInField::Password {
        return line.build();
    }
    let (glyph, says) = if form.shown {
        (&icons::EYE_OFF, "Hide password")
    } else {
        (&icons::EYE, "Show password")
    };
    let eye = kit::icon_button(
        cx,
        "card-ways-eye",
        glyph,
        says,
        28.0,
        |s: &mut State, _: &mut Tx| {
            let form = &mut s.cards.form;
            form.shown = !form.shown;
            form.password.set_revealed(form.shown);
        },
    );
    rune::el()
        .w_full()
        .child(line.build())
        .child(eye.pin(None, None, Some(4.0), Some(4.0)))
}

/// A login 1Password has for this site.
fn pick(t: &'static theme::Theme, ways: &Ways, login: &Found) -> El {
    let (ways, item) = (ways.clone(), login.item.clone());
    let mut say = Say::new(t, theme::md().medium(), t.text, false);
    say.exact(&login.title, false).own("  ").quiet(|s| {
        s.exact(&login.vault, false);
    });
    row()
        .key(format!("card-ways:{}", login.item))
        .role("button")
        .label(format!("{} in {}", login.title, login.vault))
        .help(format!("{} in {}", login.title, login.vault))
        .focusable(true)
        .w_full()
        .min_h(36.0)
        .items_center()
        .gap(8.0)
        .px(12.0)
        .py(6.0)
        .radius(radius::MD)
        .border(1.0, t.text.alpha(0.13))
        .hover(t.hover)
        .press(t.selected)
        .child(icon(&icons::KEY_ROUND, 14.0, t.text))
        .child(say.build().grow(1.0).min_w(0.0))
        .on_press(move |s: &mut State, _: &mut Tx| {
            let Some(seal_to) = ways.seal_to.clone() else {
                return;
            };
            if !matches!(s.cards.form.picker, Some(Picker::Choose(_))) {
                return;
            }
            s.cards.form.picker = Some(Picker::Importing);
            s.cards.own(&ways.request).from_form = true;
            s.act(Act::Pick {
                request: ways.request.clone(),
                item: item.clone(),
                code: ways.asks.contains(&SignInField::Otp),
                seal_to,
            });
        })
}

fn connect(s: &State, cx: &Cx<State>, ways: &Ways, problem: Option<&'static str>) -> Vec<El> {
    let form = &s.cards.form;
    let sends = {
        let ways = ways.clone();
        move |s: &mut State, _: &mut Tx| {
            let form = &mut s.cards.form;
            if form.token.text.trim().is_empty()
                || !matches!(form.picker, Some(Picker::Connect { .. }))
            {
                return;
            }
            let token = Secret::new(&form.token.text);
            form.token = TextEdit::new("").secure();
            form.picker = Some(Picker::Connecting);
            let machines = boxes(&s.cards.machines);
            s.act(Act::Connect {
                request: ways.request.clone(),
                site: ways.site.clone(),
                token,
                machines,
            });
        }
    };
    vec![
        kit::field::field(
            cx,
            "card-ways-token",
            "1Password service account token",
            &form.token,
            |s| &mut s.cards.form.token,
        )
        .mono()
        .placeholder("ops_…")
        .describe(CONNECT_NOTE)
        .error(problem)
        .autofocus()
        .on_submit(sends.clone())
        .build(),
        row()
            .items_center()
            .gap(12.0)
            .child(
                kit::button(
                    cx,
                    "card-ways-connect",
                    "Connect 1Password",
                    Kind::Primary,
                    sends,
                )
                .tall()
                .disabled(form.token.text.trim().is_empty())
                .build(),
            )
            .child(
                kit::button(
                    cx,
                    "card-ways-accounts",
                    "1Password service accounts",
                    Kind::Link,
                    TxHandler::any(|tx: &mut Tx| {
                        // With no browser to open there is nothing more to do.
                        let _ = tx.open_url(SERVICE_ACCOUNTS);
                    }),
                )
                .build(),
            ),
    ]
}
