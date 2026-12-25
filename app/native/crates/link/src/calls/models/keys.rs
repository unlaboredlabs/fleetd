//! What a person types that nobody may see again, on its way to where today's app sends it: a provider's key, an
//! endpoint's and Claude Code's token are sealed to the machines that keep them; the code a sign-in page shows is
//! passed on once. None of it is kept, said back or printed: an `Act` only names whose it was.

use std::time::Duration;

use super::{Act, Area, Company, Done, Heard, Tag, TriedIn, endpoint, names_accounts};
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::model::Trouble;
use crate::seal::{Secret, seal, wipe};
use crate::space::random_id;
use crate::wire;
use crate::wire::{Shape, Wire};

use super::super::Desk;

/// A little longer than the hub gives a sign-in's start, so its own reason shows rather than ours.
const START: Duration = Duration::from_secs(130);
/// What the hub gives a machine to finish one.
const FINISH: Duration = Duration::from_secs(100);
/// How often Grok's page is asked after: it shows no code to bring back.
const LOOK: Duration = Duration::from_secs(2);

/// Anthropic's own address, which Claude's field starts on; the hub isn't told it.
pub const ANTHROPIC: &str = "https://api.anthropic.com";

/// The machines that keep a secret, each with the key it is sealed to: `approvals::boxes`.
pub type Boxes = Vec<(String, String)>;

#[derive(Debug)]
pub enum Ask {
    /// The workspace's key at a company; empty keeps the saved one, and an empty endpoint is the company's own.
    Key {
        company: Company,
        key: Secret,
        endpoint: String,
        boxes: Boxes,
    },
    /// What `claude setup-token` printed; `add`: beside the plans there are.
    Token {
        token: Secret,
        add: bool,
        boxes: Boxes,
    },
    Endpoint(Typed),
    /// Starts a person's own sign-in at a company, in place of the one before.
    SignIn {
        company: Company,
        add: bool,
    },
    /// The code its page shows, or the address ChatGPT's ends on.
    Code(Secret),
    /// The person went elsewhere.
    Leave,
}

/// An endpoint as typed: tested, and saved when that works.
#[derive(Debug)]
pub struct Typed {
    /// The one it changes.
    pub id: Option<String>,
    pub name: String,
    pub address: String,
    pub key: Secret,
    /// The saved key isn't for this address.
    pub no_key: bool,
    /// The model to test it with, and how much that reads at once.
    pub model: Option<(String, u64)>,
    pub boxes: Boxes,
}

/// How a sign-in stands.
#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    /// The page to open.
    Page(String),
    In,
    /// It never started; `credits`: the workspace has none for the computer it takes.
    NotStarted {
        why: Trouble,
        credits: bool,
    },
    /// It didn't end well: its page and code are spent.
    Refused(Trouble),
    /// Another one took its place.
    Replaced,
}

/// What comes back of a sign-in.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Back {
    Started,
    Coded,
    /// Whether Grok's page was approved.
    Looked,
    Left,
}

/// The one sign-in on its way.
pub(super) struct Going {
    company: Company,
    /// Counted: what comes back of an earlier one is nobody's.
    run: u32,
    /// Our name for it at the hub, where the hub waits for its page.
    attempt: Option<String>,
    page: String,
}

wire! {
    Signed = "ModelSigninOutput" { page "loginUrl": Option<String>, now "signedIn": Option<String> }
    ClaudeSigned = "ClaudeSigninOutput" { page "loginUrl": Option<String>, now "signedIn": bool }
}

fn no(message: &str, fix: &str) -> Trouble {
    Trouble {
        code: "invalid".into(),
        message: message.into(),
        fix: Some(fix.into()),
    }
}

/// Pasted words without what a copy brings along: spaces around them, and quotes.
fn bare(typed: &Secret) -> &str {
    let quote = |c| matches!(c, '"' | '\'');
    let words = typed.words().trim();
    let words = words.strip_prefix(quote).unwrap_or(words);
    words.strip_suffix(quote).unwrap_or(words)
}

fn broken(words: &str) -> bool {
    words.contains(|c: char| c.is_whitespace() || c == '\0')
}

fn key(typed: &Secret, fix: &str) -> Result<Secret, Trouble> {
    let key = bare(typed);
    if key.is_empty() || broken(key) {
        let what = "That isn't an API key: it has spaces or line breaks in it.";
        return Err(no(what, fix));
    }
    Ok(Secret::new(key))
}

fn token(typed: &Secret) -> Result<Secret, Trouble> {
    let token = bare(typed);
    let paste = "Paste the code that starts with sk-ant-oat.";
    let (what, fix) = if token.is_empty() {
        ("Paste the code first.", "It starts with sk-ant-oat.")
    } else if broken(token) {
        let what = "That isn't the code: it has spaces or line breaks in it.";
        (what, paste)
    } else if token.starts_with("sk-ant-api") {
        (
            "That's an API key, not the code.",
            "Add it with Use an API key instead, or paste the code that starts with sk-ant-oat.",
        )
    } else if !token.starts_with("sk-ant-oat") {
        ("That isn't the code Claude gave you.", paste)
    } else {
        return Ok(Secret::new(token));
    };
    Err(no(what, fix))
}

/// `value` sealed to each machine that keeps it, as the hub takes it.
fn sealed(value: &Secret, mut boxes: Boxes) -> Result<String, Trouble> {
    if boxes.is_empty() {
        return Err(no(
            "No machine can keep the key yet.",
            "Connect a computer in Settings › Machines, then save it again.",
        ));
    }
    boxes.sort();
    let each = boxes.iter().map(|(machine, key)| {
        let sealed = seal(key, value);
        let sealed = sealed.map_err(|e| no(&format!("{machine}: {}", e.message), e.fix))?;
        let one = Obj::new().str("machineId", machine).str("sealed", &sealed);
        Ok(one.end())
    });
    let all: Vec<String> = each.collect::<Result<_, Trouble>>()?;
    Ok(format!("[{}]", all.join(",")))
}

/// Where a company's keys are made, and whose its own endpoint is.
fn places(company: Company) -> (&'static str, &'static str) {
    match company {
        Company::Claude => ("the Claude Console", "Anthropic"),
        Company::Google => ("Google AI Studio", "Google"),
        Company::Xai => ("console.x.ai", "xAI"),
        Company::Openai => ("platform.openai.com", "OpenAI"),
    }
}

/// Another endpoint than the company's own, as the hub takes it.
fn gateway(company: Company, typed: &str) -> Result<Option<String>, Trouble> {
    let at = typed.trim().trim_end_matches('/');
    let own = company == Company::Claude && at.eq_ignore_ascii_case(ANTHROPIC);
    if at.is_empty() || own {
        return Ok(None);
    }
    let rest = at
        .strip_prefix("https://")
        .or_else(|| at.strip_prefix("http://"));
    if rest.is_some_and(|r| (1..=500).contains(&r.len()) && !broken(r)) {
        return Ok(Some(at.to_owned()));
    }
    let own = places(company).1;
    let fix = format!(
        "Paste the gateway's base URL, such as https://gateway.example.com, or leave it empty for {own}'s own."
    );
    Err(no("The endpoint isn't an http:// or https:// URL.", &fix))
}

fn key_input(company: Company, typed: &Secret, at: &str, boxes: Boxes) -> Result<String, Trouble> {
    let at = gateway(company, at)?;
    let sealed = if typed.is_empty() {
        "[]".into()
    } else {
        let place = places(company).0;
        let fix = format!("Copy the key again from {place} and paste only the key.");
        sealed(&key(typed, &fix)?, boxes)?
    };
    let input = Obj::new().raw("sealed", &sealed);
    Ok(input.maybe(at, |o, at| o.str("endpoint", &at)).end())
}

fn endpoint_input(typed: Typed) -> Result<String, Trouble> {
    let input = typed.id.as_deref().map_or_else(Obj::new, endpoint);
    let input = input
        .str("name", &typed.name)
        .str("address", &typed.address)
        .maybe(typed.model, |o, (id, context)| {
            let model = Obj::new().str("id", &id).num("context", context);
            o.raw("model", &model.end())
        });
    if typed.key.is_empty() {
        let drops = typed.no_key && typed.id.is_some();
        return Ok(input
            .maybe(drops.then_some(true), |o, n| o.bool("noKey", n))
            .end());
    }
    let key = key(&typed.key, "Copy the key again and paste only the key.")?;
    Ok(input.raw("sealed", &sealed(&key, typed.boxes)?).end())
}

/// The call a company's sign-in goes through, and what each of its steps says.
fn signin(company: Company, attempt: Option<&str>) -> (&'static str, Obj) {
    match company {
        Company::Claude => ("claude_signin", Obj::new()),
        _ => {
            let input = Obj::new().str("provider", company.id());
            let input = input.maybe(attempt, |o, a| o.str("attemptId", a));
            ("model_signin", input)
        }
    }
}

impl Area {
    pub(super) fn typed(&mut self, desk: &mut dyn Desk<Self>, ask: Ask) {
        match ask {
            Ask::Key {
                company,
                key,
                endpoint,
                boxes,
            } => {
                let tool = match company {
                    Company::Claude => "claude_hub_api_set",
                    Company::Google => "gemini_key_set",
                    Company::Xai => "xai_key_set",
                    Company::Openai => "openai_key_set",
                };
                let input = key_input(company, &key, &endpoint, boxes);
                Self::save(desk, tool, CALL_TIMEOUT, Act::Key(company), input);
            }
            Ask::Token {
                token: typed,
                add,
                boxes,
            } => {
                let sealed = token(&typed).and_then(|t| sealed(&t, boxes));
                let input = sealed.map(|s| {
                    let input = Obj::new().raw("sealed", &s);
                    input
                        .maybe(add.then_some(true), |o, a| o.bool("add", a))
                        .end()
                });
                let tool = "claude_subscription_set";
                Self::save(desk, tool, CALL_TIMEOUT, Act::Token, input);
            }
            Ask::Endpoint(typed) => {
                let act = Act::Endpoint(typed.id.clone());
                let tool = match typed.id {
                    Some(_) => "ai_connection_set",
                    None => "ai_connection_add",
                };
                Self::save(desk, tool, super::TEST, act, endpoint_input(typed));
            }
            Ask::SignIn { company, add } => {
                self.leave(desk);
                self.runs += 1;
                self.going = Some(Going {
                    company,
                    run: self.runs,
                    attempt: (company == Company::Xai).then(random_id),
                    page: String::new(),
                });
                self.step(desk, Back::Started, START, |o| {
                    o.maybe(add.then_some(true), |o, a| o.bool("add", a))
                });
            }
            Ask::Code(code) => {
                self.step(desk, Back::Coded, FINISH, |o| {
                    o.str("code", code.words().trim())
                });
            }
            Ask::Leave => self.leave(desk),
        }
    }

    /// Sends what was sealed, or says why it can't be.
    fn save(
        desk: &mut dyn Desk<Self>,
        tool: &str,
        time: Duration,
        act: Act,
        input: Result<String, Trouble>,
    ) {
        match input {
            Ok(input) => desk.call(tool, &input, time, Tag::Did(act)),
            Err(why) => desk.say(Heard::Did(act, Err(why))),
        }
    }

    /// One step of the sign-in on its way. Its words may hold the code: ours are wiped once they are sent.
    fn step(
        &self,
        desk: &mut dyn Desk<Self>,
        back: Back,
        time: Duration,
        with: impl FnOnce(Obj) -> Obj,
    ) {
        if let Some(going) = &self.going {
            let (tool, input) = signin(going.company, going.attempt.as_deref());
            let input = with(input).end();
            desk.call(tool, &input, time, Tag::SignIn(going.run, back));
            wipe(&mut input.into_bytes());
        }
    }

    /// Ends the sign-in on its way. Only Grok's waits at the hub until it is told.
    fn leave(&mut self, desk: &mut dyn Desk<Self>) {
        if self.going.as_ref().is_some_and(|g| g.attempt.is_some()) {
            self.step(desk, Back::Left, CALL_TIMEOUT, |o| o.str("code", "cancel"));
        }
        self.going = None;
    }

    /// Time to ask whether Grok's page was approved.
    pub(super) fn look(&self, desk: &mut dyn Desk<Self>, run: u32) {
        if self.going.as_ref().is_some_and(|g| g.run == run) {
            self.step(desk, Back::Looked, FINISH, |o| o.str("code", "finish"));
        }
    }

    pub(super) fn signs_in(
        &mut self,
        desk: &mut dyn Desk<Self>,
        run: u32,
        back: Back,
        got: Result<Json<'_>, CallError>,
    ) {
        let Some(going) = self.going.as_mut().filter(|g| g.run == run) else {
            return;
        };
        let company = going.company;
        let signed = |json| match company {
            Company::Claude => ClaudeSigned::wire(json).map(|s| (s.page, s.now)),
            _ => Signed::wire(json).map(|s| (s.page, s.now.is_some())),
        };
        let page = got.map(|json| signed(json).unwrap_or_default());
        let step = match (back, page) {
            (Back::Started, Ok((Some(page), false))) => {
                going.page.clone_from(&page);
                if going.attempt.is_some() {
                    desk.later(LOOK, Tag::SignIn(run, Back::Looked));
                }
                return desk.say(Heard::SignIn(company, Step::Page(page)));
            }
            // Not yet; or the link was down, and the hub may know better.
            (Back::Looked, Ok((Some(page), false))) if page == going.page => {
                return desk.later(LOOK, Tag::SignIn(run, Back::Looked));
            }
            (Back::Looked, Err(e)) if matches!(&*e.code, "offline" | "disconnected") => {
                return desk.later(LOOK, Tag::SignIn(run, Back::Looked));
            }
            (Back::Looked, Ok((_, false))) => Step::Replaced,
            (_, Ok(_)) => Step::In,
            (Back::Started, Err(e)) => Step::NotStarted {
                credits: e.reason.as_deref() == Some("claude_signin_needs_credits"),
                why: super::trouble(e),
            },
            (_, Err(e)) => Step::Refused(super::trouble(e)),
        };
        self.going = None;
        if step == Step::In {
            self.again(desk, names_accounts);
        }
        desk.say(Heard::SignIn(company, step));
    }

    /// What came of an endpoint as typed.
    pub(super) fn endpoint_saved(
        &mut self,
        desk: &mut dyn Desk<Self>,
        id: Option<&str>,
        got: Result<Json<'_>, CallError>,
    ) -> Result<Done, Trouble> {
        let got = super::read(got, TriedIn::wire)?;
        Ok(Done::Tried(self.tried(desk, got, id.unwrap_or_default())))
    }
}

pub fn shapes() -> Vec<Shape> {
    vec![Signed::shape(), ClaudeSigned::shape()]
}

#[cfg(test)]
mod tests {
    use super::super::super::trial::Trial;
    use super::*;

    /// A key made up for tests, never one that opens anything.
    const TYPED: &str = " \"sk-ant-api03-made-up\"\n";
    const CODE: &str = "made-up-code#state";

    fn boxes() -> Boxes {
        // 32 bytes of 9 and of 1: curve points nobody holds the other half of.
        let key = |b: u8| crate::b64::standard(&[b; 32]);
        vec![("devbox".into(), key(9)), ("attic".into(), key(1))]
    }

    fn refused(code: &str, reason: Option<&str>) -> CallError {
        CallError {
            code: code.into(),
            message: "No.".into(),
            fix: None,
            reason: reason.map(Into::into),
        }
    }

    fn trouble(t: &mut Trial<Area>) -> String {
        match t.table.said.pop() {
            Some(Heard::Did(_, Err(why))) => why.message,
            other => panic!("{other:?}"),
        }
    }

    fn step(t: &mut Trial<Area>) -> Step {
        match t.table.said.pop() {
            Some(Heard::SignIn(_, step)) => step,
            other => panic!("{other:?}"),
        }
    }

    fn key_ask(key: &str, endpoint: &str, boxes: Boxes) -> super::super::Ask {
        super::super::Ask::Typed(Ask::Key {
            company: Company::Claude,
            key: Secret::new(key),
            endpoint: endpoint.into(),
            boxes,
        })
    }

    fn sign_in(company: Company) -> Trial<Area> {
        let mut t = Trial::<Area>::default();
        t.ask(super::super::Ask::Typed(Ask::SignIn {
            company,
            add: false,
        }));
        t
    }

    #[test]
    fn a_key_leaves_only_sealed_to_each_machine() {
        let mut t = Trial::<Area>::default();
        let ask = key_ask(TYPED, "https://api.anthropic.com/", boxes());
        assert!(!format!("{ask:?}").contains("made-up"));
        t.ask(ask);
        let input = t.answer("claude_hub_api_set", "{}");
        assert!(input.starts_with(r#"{"sealed":[{"machineId":"attic","sealed":""#));
        assert!(input.contains(r#"{"machineId":"devbox","sealed":""#));
        assert!(!input.contains("made-up") && !input.contains("endpoint"));
        let did = Heard::Did(Act::Key(Company::Claude), Ok(Done::Plain));
        assert_eq!(t.table.said, [did]);
        assert!(t.table.kept.is_empty());
    }

    #[test]
    fn a_new_endpoint_keeps_the_saved_key() {
        let mut t = Trial::<Area>::default();
        t.ask(key_ask("", " https://gateway.example.com// ", boxes()));
        assert_eq!(
            t.answer("claude_hub_api_set", "{}"),
            r#"{"sealed":[],"endpoint":"https://gateway.example.com"}"#
        );
    }

    #[test]
    fn what_cant_be_right_is_said_before_it_is_sent() {
        let mut t = Trial::<Area>::default();
        for (key, at, words) in [
            ("two words", "", "That isn't an API key"),
            ("   ", "", "That isn't an API key"),
            ("sk-1", "gateway", "The endpoint isn't"),
            ("sk-1", "https://", "The endpoint isn't"),
        ] {
            t.ask(key_ask(key, at, boxes()));
            assert!(trouble(&mut t).starts_with(words), "{key} {at}");
        }
        t.ask(key_ask("sk-1", "", Boxes::new()));
        assert_eq!(trouble(&mut t), "No machine can keep the key yet.");
        t.ask(key_ask("sk-1", "", vec![("devbox".into(), "x".into())]));
        assert_eq!(
            trouble(&mut t),
            "devbox: That machine's encryption key isn't valid."
        );
        for (token, words) in [
            (" ", "Paste the code first."),
            (TYPED, "That's an API key, not the code."),
            ("sk-ant-oat01 x", "That isn't the code: it has spaces"),
            ("hello", "That isn't the code Claude gave you."),
        ] {
            t.ask(super::super::Ask::Typed(Ask::Token {
                token: Secret::new(token),
                add: false,
                boxes: boxes(),
            }));
            assert!(trouble(&mut t).starts_with(words), "{token}");
        }
        assert!(t.table.calls.is_empty());
    }

    #[test]
    fn claude_codes_token_can_be_a_further_plan() {
        let mut t = Trial::<Area>::default();
        t.ask(super::super::Ask::Typed(Ask::Token {
            token: Secret::new("'sk-ant-oat01-made-up'"),
            add: true,
            boxes: boxes(),
        }));
        let input = t.answer("claude_subscription_set", "{}");
        assert!(input.ends_with(r#""add":true}"#) && !input.contains("made-up"));
        assert_eq!(t.table.said, [Heard::Did(Act::Token, Ok(Done::Plain))]);
    }

    #[test]
    fn an_endpoint_that_moved_drops_the_key_it_had() {
        let mut t = Trial::<Area>::default();
        let mut typed = Typed {
            id: Some("c1".into()),
            name: "Attic".into(),
            address: "http://attic:8000".into(),
            key: Secret::new(""),
            no_key: true,
            model: Some(("qwen".into(), 128_000)),
            boxes: boxes(),
        };
        t.ask(super::super::Ask::Typed(Ask::Endpoint(typed)));
        assert_eq!(
            t.answer(
                "ai_connection_set",
                r#"{"failure":{"at":"key","text":"No."}}"#
            ),
            r#"{"connectionId":"c1","name":"Attic","address":"http://attic:8000","model":{"id":"qwen","context":128000},"noKey":true}"#
        );
        let Some(Heard::Did(Act::Endpoint(Some(_)), Ok(Done::Tried(_)))) = t.table.said.pop()
        else {
            panic!()
        };
        typed = Typed {
            id: None,
            name: "Attic".into(),
            address: "http://attic:8000".into(),
            key: Secret::new("made-up"),
            no_key: true,
            model: None,
            boxes: boxes(),
        };
        t.ask(super::super::Ask::Typed(Ask::Endpoint(typed)));
        let input = t.answer("ai_connection_add", r#"{"needsModel":true}"#);
        assert!(input.contains(r#""sealed":[{"#) && !input.contains("noKey"));
        assert!(!input.contains("made-up"));
    }

    #[test]
    fn a_sign_in_takes_the_code_its_page_shows() {
        let mut t = sign_in(Company::Openai);
        let page = r#"{"loginUrl":"https://login.example/1"}"#;
        assert_eq!(t.answer("model_signin", page), r#"{"provider":"openai"}"#);
        assert_eq!(step(&mut t), Step::Page("https://login.example/1".into()));
        assert!(t.table.later.is_empty(), "only Grok's is asked after");
        let ask = super::super::Ask::Typed(Ask::Code(Secret::new(CODE)));
        assert!(!format!("{ask:?}").contains("made-up"));
        t.ask(ask);
        let input = t.answer("model_signin", r#"{"signedIn":"ada@example.com"}"#);
        assert_eq!(
            input,
            r#"{"provider":"openai","code":"made-up-code#state"}"#
        );
        assert_eq!(step(&mut t), Step::In);
    }

    #[test]
    fn claudes_has_a_call_of_its_own_and_may_need_credits() {
        let mut t = sign_in(Company::Claude);
        let why = refused("forbidden", Some("claude_signin_needs_credits"));
        assert_eq!(t.refuse("claude_signin", why), "{}");
        assert!(matches!(
            step(&mut t),
            Step::NotStarted { credits: true, .. }
        ));
        // Its code is nobody's any more.
        t.ask(super::super::Ask::Typed(Ask::Code(Secret::new(CODE))));
        assert!(t.table.calls.is_empty());
        let mut t = sign_in(Company::Claude);
        t.answer("claude_signin", r#"{"signedIn":true}"#);
        assert_eq!(step(&mut t), Step::In, "a machine may be signed in already");
    }

    #[test]
    fn a_refused_code_ends_the_sign_in() {
        let mut t = sign_in(Company::Google);
        t.answer("model_signin", r#"{"loginUrl":"https://login.example/1"}"#);
        t.ask(super::super::Ask::Typed(Ask::Code(Secret::new(CODE))));
        t.refuse("model_signin", refused("invalid", None));
        assert!(matches!(step(&mut t), Step::Refused(_)));
    }

    #[test]
    fn groks_page_is_asked_after_until_it_is_approved() {
        let mut t = sign_in(Company::Xai);
        let page = r#"{"loginUrl":"https://login.example/1"}"#;
        let input = t.answer("model_signin", page);
        let attempt = input.split('"').nth(7).unwrap().to_owned();
        assert_eq!(step(&mut t), Step::Page("https://login.example/1".into()));
        t.back();
        assert_eq!(
            t.answer("model_signin", page),
            format!(r#"{{"provider":"xai","attemptId":"{attempt}","code":"finish"}}"#)
        );
        t.back();
        t.refuse("model_signin", CallError::offline());
        t.back();
        assert!(t.table.said.is_empty());
        t.answer("model_signin", r#"{"signedIn":"ada"}"#);
        assert_eq!(step(&mut t), Step::In);
        assert!(t.table.later.is_empty());
    }

    #[test]
    fn groks_other_page_means_another_sign_in_took_over() {
        let mut t = sign_in(Company::Xai);
        t.answer("model_signin", r#"{"loginUrl":"https://login.example/1"}"#);
        t.back();
        t.answer("model_signin", r#"{"loginUrl":"https://login.example/2"}"#);
        assert_eq!(step(&mut t), Step::Replaced);
    }

    #[test]
    fn groks_sign_in_goes_on_after_the_link_was_down() {
        let mut t = sign_in(Company::Xai);
        t.answer("model_signin", r#"{"loginUrl":"https://login.example/1"}"#);
        t.back();
        t.refuse("model_signin", CallError::new("disconnected", "The link broke.".into()));
        assert_eq!(t.table.later.len(), 1, "it asks again");
    }

    #[test]
    fn a_sign_in_that_was_left_says_nothing_more() {
        let mut t = sign_in(Company::Xai);
        t.ask(super::super::Ask::Typed(Ask::Leave));
        t.answer("model_signin", r#"{"loginUrl":"https://login.example/1"}"#);
        let input = t.answer("model_signin", "{}");
        assert!(input.ends_with(r#""code":"cancel"}"#));
        assert!(t.table.said.is_empty() && t.table.later.is_empty());
        let mut t = sign_in(Company::Claude);
        t.ask(super::super::Ask::Typed(Ask::Leave));
        t.answer("claude_signin", r#"{"signedIn":true}"#);
        assert!(t.table.said.is_empty() && t.table.calls.is_empty());
    }
}
