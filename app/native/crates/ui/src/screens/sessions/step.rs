//! What an agent (or a person) did on a screen, in words: a browser's step by the page's own names, a device's and a
//! desktop's by their verbs. The same words as today's app; never a ref, a selector or an address as typed.

use link::calls::screens::{FrameBox, Step};

use crate::screens::panel::steps::{
    Page, Tense, browser_failed, browser_part, browser_said, browser_target_name, opened_title, page_name, shell_words,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Does {
    Start,
    Open,
    Click,
    Type,
    Login,
    Read,
    Wait,
    Ask,
    Take,
    HandBack,
    End,
    /// How the screen itself is: quiet.
    Held,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Plain,
    Quiet,
    Warning,
    Danger,
}

/// A step, read from what the computer wrote down.
#[derive(Clone, Debug, PartialEq)]
pub struct Did {
    /// In ms since the screen began.
    pub at: u64,
    pub seq: u64,
    pub does: Does,
    pub by_person: bool,
    /// What the command named: an address, a selector, a ref. For its tooltip only.
    pub target: String,
    /// What was typed or read, the reason it asked, the title of what opened, or the words of any other step.
    text: Option<String>,
    /// Why it failed, once it did.
    failed: Option<String>,
    /// What it acted on in the page after it, and where that was in the picture.
    pub selector: Option<String>,
    pub place: Option<FrameBox>,
}

/// Its line in a list.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Line {
    pub words: String,
    pub tone: Tone,
}

const COMMANDS: &[(&str, &str)] = &[
    ("hover", "Pointed at the page"),
    ("check", "Ticked a box"),
    ("uncheck", "Unticked a box"),
    ("scroll", "Scrolled the page"),
    ("scrollintoview", "Scrolled the page"),
    ("screenshot", "Took a screenshot"),
    ("back", "Went back"),
    ("forward", "Went forward"),
    ("reload", "Reloaded the page"),
    ("eval", "Ran a script on the page"),
    ("close", "Closed the browser"),
    ("upload", "Uploaded a file"),
    ("drag", "Dragged on the page"),
];

const DESKTOP: &[(&str, &str)] = &[
    ("screenshot", "Took a screenshot"),
    ("left_click", "Clicked"),
    ("right_click", "Right-clicked"),
    ("middle_click", "Middle-clicked"),
    ("double_click", "Double-clicked"),
    ("triple_click", "Triple-clicked"),
    ("mouse_move", "Moved the pointer"),
    ("left_click_drag", "Dragged"),
    ("scroll", "Scrolled"),
    ("wait", "Waited"),
    ("cursor_position", "Read the pointer’s place"),
];

const DEVICE: &[(&str, &str)] = &[
    ("tap", "Tapped"),
    ("click", "Tapped"),
    ("press", "Pressed"),
    ("fill", "Typed in"),
    ("type", "Typed"),
    ("swipe", "Swiped"),
    ("scroll", "Scrolled"),
    ("open", "Opened"),
    ("launch", "Opened"),
    ("install", "Installed"),
    ("back", "Went back"),
    ("home", "Went to the home screen"),
    ("screenshot", "Took a screenshot"),
    ("snapshot", "Read the screen"),
];

/// What a computer writes down of the screen itself. A failed one says why itself.
const SCREEN: &[(&str, &str)] = &[
    ("sim_resumed", "Went on after an update"),
    ("desktop_adopted", "Went on after an update"),
    ("device_adopted", "Went on after an update"),
    ("device_reconnected", "Reached the phone again"),
    ("device_gone", "The phone was gone"),
    ("desktop_gone", "The desktop was gone"),
    ("video_lost", "The video up to here was lost"),
    ("lease_taken", "Took the Mac’s mouse and keys"),
    ("lease_lost", "Let go of the Mac’s mouse and keys"),
    ("agent_resumed", "Its agent went on"),
    ("agent_session_ended", "Its agent finished"),
    ("idle", "Nothing happened for a while"),
];

fn said(list: &[(&str, &'static str)], verb: &str) -> Option<&'static str> {
    let verb = verb.to_lowercase();
    list.iter().find(|(v, _)| *v == verb).map(|(_, words)| *words)
}

/// A CSS selector: not one of the browser tool's own refs (`@e3`) or locators (`text=…`).
fn css(target: &str) -> Option<String> {
    let locator = target
        .split_once('=')
        .is_some_and(|(kind, _)| !kind.is_empty() && kind.bytes().all(|b| b.is_ascii_lowercase()));
    (!target.is_empty() && !target.starts_with('@') && !locator).then(|| target.into())
}

fn host(url: &str) -> Option<&str> {
    let rest = url.split_once("://")?.1;
    let host = rest.split(['/', '?', '#']).next()?;
    let host = host.rsplit('@').next()?;
    (!host.is_empty()).then_some(host)
}

fn device(command: &str) -> String {
    let words = shell_words(command);
    let at = words.iter().position(|w| w == "agent-device" || w.ends_with("/agent-device"));
    let mut rest = words[at.map_or(0, |i| i + 1)..].iter().filter(|w| !w.starts_with("--"));
    let Some(verb) = rest.next().filter(|v| !v.is_empty()) else {
        return "Drove the device".into();
    };
    let what = rest.map(String::as_str).collect::<Vec<_>>().join(" ");
    match said(DEVICE, verb) {
        None => format!("Ran {verb} {what}").trim_end().into(),
        Some(said) if what.is_empty() => said.into(),
        Some(said) if what.starts_with('@') || what.contains('.') => format!("{said} {what}"),
        Some(said) => format!("{said} “{what}”"),
    }
}

fn desktop(action: &str, text: Option<&str>) -> String {
    match (action, text) {
        ("type", Some(text)) => format!("Typed “{text}”"),
        ("key", Some(text)) => format!("Pressed {text}"),
        ("launch" | "agent_desktop", Some(text)) => format!("Ran {text}"),
        _ => said(DESKTOP, action).unwrap_or("Used the desktop").into(),
    }
}

/// How a phone is held: "On its side and open".
fn held(turned: Option<&str>, fold: Option<&str>) -> String {
    let turned = match turned {
        Some("landscape_left" | "landscape_right") => "On its side",
        Some("portrait_upside_down") => "Upside down",
        _ => "Upright",
    };
    match fold {
        Some("open") => format!("{turned} and open"),
        Some("closed") => format!("{turned} and closed"),
        Some(_) => format!("{turned} and half open"),
        None => turned.into(),
    }
}

impl Did {
    /// None for a line that touched no page: the browser tool's own help.
    pub fn of(step: &Step) -> Option<Did> {
        let args = step.args.json();
        let arg = |key: &str| args.get(key).and_then(link::json::Json::str).filter(|v| !v.is_empty());
        let mut did = Did {
            at: step.offset,
            seq: step.seq,
            does: Does::Other,
            by_person: false,
            target: String::new(),
            text: None,
            failed: (!step.ok).then(|| "failed".into()),
            selector: None,
            place: None,
        };
        match step.tool.as_str() {
            "agent-browser" => {
                let command = arg("command").unwrap_or_default();
                let words = browser_part(&command)?;
                // Failed only when the browser said so: the shell's exit may be a command chained after it.
                did.failed = browser_failed(&command, step.ok, step.result.as_deref());
                did.browser(&words, step.result.as_deref());
            }
            "agent-device" => did.text = Some(device(&arg("command").unwrap_or_default())),
            "desktop" => did.text = Some(desktop(&arg("action").unwrap_or_default(), arg("text").as_deref())),
            "session_start" => {
                did.does = Does::Start;
                did.text = match arg("kind").as_deref() {
                    Some("android") => Some("an Android phone".into()),
                    Some("linux_desktop") => Some("a Linux desktop".into()),
                    Some("mac") => Some("on the agents’ Mac".into()),
                    _ => None,
                };
            }
            "sim_start" => (did.does, did.text) = (Does::Start, arg("device").map(Into::into)),
            "device" => {
                did.does = Does::Held;
                did.text = Some(held(arg("orientation").as_deref(), arg("fold").as_deref()));
            }
            "session_end" | "sim_end" => did.does = Does::End,
            "app_started" => did.text = Some(format!("Started {}", arg("command").as_deref().unwrap_or("an app"))),
            "app_claimed" => did.text = Some(format!("Took {} for itself", arg("app").as_deref().unwrap_or("an app"))),
            "fill_credential" => {
                did.does = Does::Login;
                did.target = arg("target").unwrap_or_default().into();
                did.selector = css(&did.target);
                let site = step.url.as_deref().and_then(host);
                did.text = Some(site.unwrap_or("the page").into());
            }
            "request_takeover" => {
                did.does = Does::Ask;
                did.text = Some(arg("reason").unwrap_or_default().into());
            }
            "takeover" | "take_over" => (did.does, did.by_person) = (Does::Take, true),
            "handback" | "hand_back" => (did.does, did.by_person) = (Does::HandBack, true),
            other => match said(SCREEN, other) {
                Some(words) => {
                    let why = did.failed.take().and_then(|_| arg("why"));
                    did.text = Some(why.map_or(words.into(), |why| format!("{words}: {why}")));
                    did.does = if step.ok { Does::Held } else { Does::Other };
                }
                None => did.text = Some(other.replace('_', " ")),
            },
        }
        // What the computer saw it act on outranks what the command named: a ref has a selector here too.
        if let Some(target) = &step.target {
            if !target.selector.is_empty() {
                did.selector = Some(target.selector.clone());
            }
            did.place.clone_from(&target.at);
        }
        Some(did)
    }

    fn browser(&mut self, words: &[String], result: Option<&str>) {
        let at = |i: usize| words.get(i).map_or("", String::as_str);
        let some = |text: &str| Some(text.to_string());
        self.target = at(1).into();
        self.selector = css(at(1));
        match at(0).to_lowercase().as_str() {
            "open" | "goto" | "navigate" => {
                self.does = Does::Open;
                self.selector = None;
                self.text = opened_title(result);
            }
            "click" | "dblclick" => self.does = Does::Click,
            "fill" | "type" => {
                self.does = Does::Type;
                self.text = some(at(2));
            }
            "press" | "key" => {
                self.text = Some(format!("Pressed {}", at(1)));
                self.target.clear();
                self.selector = None;
            }
            "select" if at(2).is_empty() => self.text = some("Chose an option"),
            "select" => self.text = Some(format!("Chose “{}”", at(2))),
            "snapshot" => {
                self.does = Does::Read;
                self.target.clear();
                self.selector = None;
            }
            "get" => {
                self.does = Does::Read;
                self.target = words.get(2..).unwrap_or_default().join(" ");
                self.selector = css(&self.target).filter(|_| at(1) == "text");
            }
            "wait" => {
                self.does = Does::Wait;
                self.target = words[1..].join(" ");
            }
            verb => {
                let own = said(COMMANDS, verb).map(String::from);
                let own = own.or_else(|| browser_said(words, Tense::Done, Page::default()));
                self.text = Some(own.unwrap_or_else(|| "Used the browser".into()));
                self.target = words.get(1..).unwrap_or_default().join(" ");
            }
        }
    }

    /// `name`: what it acted on as the page named it, once its page was read. `title`: that page's own.
    pub fn line(&self, name: Option<&str>, title: Option<&str>) -> Line {
        let name = name.or_else(|| browser_target_name(Some(self.target.as_str())));
        let text = self.text.as_deref();
        let given = text.unwrap_or_default();
        let on = |verb: &str, plain: &str| match name {
            Some(name) => format!("{verb} “{name}”"),
            None => format!("{verb} {plain}"),
        };
        let (words, tone) = match self.does {
            Does::Start => (format!("Started {}", text.unwrap_or("a fresh browser")), Tone::Quiet),
            Does::Open => {
                let page = page_name(text.or(title), Some(&self.target));
                (format!("Opened {}", page.as_deref().unwrap_or("a page")), Tone::Plain)
            }
            Does::Click => (on("Clicked", "on the page"), Tone::Plain),
            Does::Type => {
                let into = name.map(|n| format!(" into “{n}”")).unwrap_or_default();
                (format!("Typed “{given}”{into}"), Tone::Plain)
            }
            Does::Login => (format!("Signed in to {given} from the vault"), Tone::Plain),
            Does::Read => ("Read the page".into(), Tone::Plain),
            Does::Wait => ("Waited for the page".into(), Tone::Plain),
            Does::Ask => (format!("Asked you to take over: {given}"), Tone::Warning),
            Does::Take => ("You took over".into(), Tone::Quiet),
            Does::HandBack => ("You handed back".into(), Tone::Quiet),
            Does::End => ("Ended the screen".into(), Tone::Quiet),
            Does::Held => (given.into(), Tone::Quiet),
            Does::Other => (given.into(), Tone::Plain),
        };
        match &self.failed {
            Some(why) => Line {
                words: format!("{words} · {why}"),
                tone: Tone::Danger,
            },
            None => Line { words, tone },
        }
    }
}

/// An agent's last step while its screen is live.
pub fn doing(step: &Step) -> String {
    Did::of(step).map_or_else(|| "Working in the page".into(), |d| d.line(None, None).words)
}

#[cfg(test)]
mod tests {
    use link::json::Json;
    use link::wire::Wire;

    use super::*;

    fn said(tool: &str, args: &str) -> String {
        let step = format!(r#"{{"seq":1,"offsetMs":0,"durationMs":0,"tool":"{tool}","args":{args},"ok":true}}"#);
        let step = Json::parse_str(&step).and_then(Step::wire).expect("a step");
        Did::of(&step).expect("something done").line(None, None).words
    }

    #[test]
    fn what_was_done_to_a_screen_itself_is_in_words_too() {
        assert_eq!(said("session_start", "{}"), "Started a fresh browser");
        assert_eq!(said("session_start", r#"{"kind":"android"}"#), "Started an Android phone");
        assert_eq!(said("session_start", r#"{"kind":"linux_desktop"}"#), "Started a Linux desktop");
        assert_eq!(said("session_start", r#"{"kind":"mac"}"#), "Started on the agents’ Mac");
        assert_eq!(said("sim_start", r#"{"device":"iPhone Duo on iOS 27.2"}"#), "Started iPhone Duo on iOS 27.2");
        assert_eq!(said("device", r#"{"orientation":"landscape_left","fold":"open"}"#), "On its side and open");
        assert_eq!(said("sim_end", "{}"), "Ended the screen");
        assert_eq!(said("app_started", r#"{"command":"xterm"}"#), "Started xterm");
    }
}
