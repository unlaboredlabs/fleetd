//! Which computers can host a screen a person asks for, how full they are, and why none can.

use link::calls::screens::{Host, HostKind, Kind, Off, Role, Session, SimModel, SimRuntime, Sims, Stage};
use rune::Icon;

use crate::icons;

/// Each kind with its name and, on one line, what it is.
pub static KINDS: [(Kind, &str, &str, &Icon); 5] = [
    (Kind::Browser, "Browser", "Saved sign-ins", &icons::GLOBE),
    (Kind::Ios, "iPhone", "Simulator", &icons::SMARTPHONE),
    (Kind::Android, "Android", "Emulator", &icons::TABLET_SMARTPHONE),
    (Kind::Linux, "Linux desktop", "With a terminal", &icons::MONITOR),
    (Kind::Mac, "Agents’ Mac", "One at a time", &icons::LAPTOP),
];

fn check<'a>(host: &'a Host, kind: &Kind) -> Option<&'a HostKind> {
    // A desktop has another word here than as a session.
    let word = if *kind == Kind::Linux { "desktop" } else { kind.as_str() };
    host.kinds.iter().find(|k| k.kind.as_str() == word)
}

fn sims(host: &Host) -> Option<&Sims> {
    check(host, &Kind::Ios)?.sims.as_ref()
}

/// The agents' Mac has only Apple's kinds, and an iPhone is only on a Mac that lends simulators.
fn offers(host: &Host, kind: &Kind) -> bool {
    match kind {
        Kind::Ios => host.mac.is_some() || host.sims.is_some(),
        Kind::Mac => true,
        _ => host.mac.is_none(),
    }
}

/// A browser has its bot's sign-ins, which are on the bot's own computer.
fn at_home(host: &Host, kind: &Kind, home: &str) -> bool {
    *kind != Kind::Browser || host.id == home
}

fn hosting(host: &Host) -> bool {
    host.roles.contains(&Role::Sessions)
}

/// A computer to choose, with its places.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Choice<'a> {
    pub host: &'a Host,
    live: u32,
    most: u32,
}

impl Choice<'_> {
    pub fn full(&self) -> bool {
        self.live >= self.most
    }

    pub fn says(&self) -> String {
        let used = format!("{} of {} in use", self.live, self.most);
        match (self.host.online, self.full()) {
            (false, _) => "Offline".into(),
            (_, true) => format!("Full · {used}"),
            _ => used,
        }
    }
}

/// Who can host this kind, those online first. `home`: the bot's own computer.
pub fn choices<'a>(hosts: &'a [Host], kind: &Kind, home: &str) -> Vec<Choice<'a>> {
    let ready = |h: &&Host| {
        offers(h, kind)
            && hosting(h)
            && h.lends
            && at_home(h, kind, home)
            && check(h, kind).is_some_and(|k| k.ready)
    };
    let mut all: Vec<_> = hosts
        .iter()
        .filter(ready)
        .map(|host| {
            // An iPhone takes one of the Mac's simulators, not one of its screens.
            let sims = sims(host).filter(|_| *kind == Kind::Ios);
            let (live, most) = sims.map_or((host.live, host.most), |s| (s.live, s.most));
            Choice { host, live, most }
        })
        .collect();
    all.sort_by_key(|c| (!c.host.online, c.host.name.to_lowercase()));
    all
}

/// The one picked while it can, else the first with a free place, else the first that is online.
pub fn chosen<'a>(all: &[Choice<'a>], picked: Option<&str>) -> Option<Choice<'a>> {
    let on = || all.iter().filter(|c| c.host.online);
    let one = on().find(|c| Some(c.host.id.as_str()) == picked);
    one.or_else(|| on().find(|c| !c.full())).or_else(|| on().next()).copied()
}

/// What would let a kind open.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fix {
    Update,
    Roles,
    Add,
    /// Nothing a person here can do but wait.
    None,
}

impl Fix {
    /// The button of someone who runs the workspace.
    pub fn label(self) -> Option<&'static str> {
        match self {
            Fix::Update => Some("Open updates"),
            Fix::Roles => Some("Open Machines"),
            Fix::Add => Some("Add machine"),
            Fix::None => None,
        }
    }
}

/// Why no computer can host a kind.
#[derive(Clone, Debug, PartialEq)]
pub struct Why {
    pub says: String,
    /// The same in a word or two, under its name.
    pub short: &'static str,
    pub fix: Fix,
    /// The computer's name, when it is about one.
    pub on: Option<String>,
}

fn many(kind: &Kind) -> &'static str {
    match kind {
        Kind::Ios => "iPhone simulators",
        Kind::Android => "Android emulators",
        Kind::Linux => "Linux desktops",
        Kind::Mac => "Agents’ Mac screens",
        _ => "Browser screens",
    }
}

fn within(kind: &Kind) -> &'static str {
    match kind {
        Kind::Browser => "browser screens",
        _ => many(kind),
    }
}

/// No computer here is of the sort it takes.
fn needs(kind: &Kind) -> Why {
    let says = match kind {
        Kind::Ios => "iPhone simulators need a Mac: one that runs agents, or one joined as the agents’ Mac.",
        Kind::Android => {
            "Android emulators need a Linux x86_64 machine with KVM (hardware virtualization), and none here hosts screens."
        }
        Kind::Linux => "Linux desktops need a Linux machine, and none here hosts screens.",
        Kind::Mac => "The agents’ Mac screen needs a Mac joined as the agents’ Mac.",
        _ => "Browser screens need a machine that hosts screens.",
    };
    let apple = matches!(kind, Kind::Ios | Kind::Mac);
    Why {
        says: says.into(),
        short: if apple { "Needs a Mac" } else { "No machine for it" },
        fix: Fix::Add,
        on: None,
    }
}

/// One computer's reason, and how far off its end is.
fn off(host: &Host, kind: &Kind) -> Option<(u8, Why)> {
    let name = &host.name;
    let why = |rank, short, fix, says| {
        let on = Some(name.clone());
        Some((rank, Why { says, short, fix, on }))
    };
    let old = || format!("{name}’s fleetd is too old to host screens from here.");
    let update = "Needs an update";
    if !host.online {
        return why(6, "Offline", Fix::None, format!("{name} is offline."));
    }
    let Some(check) = check(host, kind) else {
        return why(5, update, Fix::Update, old());
    };
    if check.ready {
        let says = || host.lends_not.clone().unwrap_or_else(old);
        return if host.lends { None } else { why(4, update, Fix::Update, says()) };
    }
    match &check.off {
        Some(Off::Off) => {
            let says = format!("{} are off on {name} until its fleetd is updated.", many(kind));
            why(1, update, Fix::Update, says)
        }
        Some(Off::Installing) => {
            let says = format!("{name} is installing what {} need.", within(kind));
            why(2, "Installing", Fix::None, says)
        }
        Some(Off::Unsupported) => Some((7, needs(kind))),
        other => {
            let failed = *other == Some(Off::Failed);
            let short = if failed { "Setup failed" } else { "Not set up" };
            let detail = check.detail.trim();
            let stop = if detail.ends_with(['.', '!', '?']) { "" } else { "." };
            why(3, short, Fix::None, format!("{name}: {detail}{stop}"))
        }
    }
}

/// Why none can host this kind: from the computer that is nearest to it. None where one can.
pub fn why_not(hosts: &[Host], kind: &Kind, home: &str) -> Option<Why> {
    if !choices(hosts, kind, home).is_empty() {
        return None;
    }
    let mut here = hosts.iter().filter(|h| at_home(h, kind, home)).peekable();
    if here.peek().is_none() {
        return Some(Why {
            says: "No machine has joined this workspace yet.".into(),
            short: "No machine",
            fix: Fix::Add,
            on: None,
        });
    }
    let here: Vec<_> = here.filter(|h| offers(h, kind)).collect();
    if here.is_empty() {
        return Some(needs(kind));
    }
    if !here.iter().any(|h| hosting(h)) {
        let one = (here.len() == 1).then(|| here[0].name.clone());
        let says = match &one {
            Some(name) => format!("{name} doesn’t host screens: it’s set to run agents only."),
            None => "No machine hosts screens: each one is set to run agents only.".into(),
        };
        return Some(Why {
            says,
            short: "No machine for screens",
            fix: Fix::Roles,
            on: one,
        });
    }
    let all = here.into_iter().filter(|h| hosting(h)).filter_map(|h| off(h, kind));
    let near = all.min_by(|a, b| (a.0, &a.1.on).cmp(&(b.0, &b.1.on)));
    Some(near.map_or_else(
        || Why {
            says: format!("No machine can host {} yet.", within(kind)),
            short: "Can’t open",
            fix: Fix::None,
            on: None,
        },
        |(_, why)| why,
    ))
}

/// Whom someone who can't do it themselves asks, and for what; none where that wouldn't help.
pub fn asks(why: &Why, kind: &Kind, admins: &[String]) -> Option<String> {
    let who = match admins {
        [] => "a workspace admin".into(),
        [one] => one.clone(),
        [one, two] => format!("{one} or {two}"),
        [one, two, ..] => format!("{one}, {two} or another admin"),
    };
    let what = match why.fix {
        Fix::Update => match &why.on {
            Some(name) => format!("update fleetd on {name}"),
            None => "update fleetd".into(),
        },
        Fix::Roles => "let a machine host screens".into(),
        Fix::Add => {
            let what = match kind {
                Kind::Ios => "a Mac",
                Kind::Android | Kind::Linux => "a Linux machine",
                Kind::Mac => "a Mac set aside for agents",
                _ => "a machine",
            };
            format!("add {what}")
        }
        Fix::None => return None,
    };
    Some(format!("Ask {who} to {what}."))
}

/// When one that nobody is at ends, on this computer.
pub fn idle(host: Option<&Host>, kind: &Kind) -> String {
    match host.and_then(|h| check(h, kind)?.idle) {
        None => "once it sits idle".into(),
        Some(1) => "after 1 minute idle".into(),
        Some(n) => format!("after {n} minutes idle"),
    }
}

/// The simulators of a Mac: iPhones, then the ones that fold, then iPads, each as the Mac lists them.
pub fn models(host: &Host) -> Vec<&SimModel> {
    let mut all: Vec<_> = sims(host).map_or(&[][..], |s| &s.models).iter().collect();
    let families = ["iphone", "foldable", "ipad"];
    all.sort_by_key(|m| families.iter().position(|f| *f == m.family).unwrap_or(families.len()));
    all
}

/// The one picked while the Mac has it, else its first.
pub fn model<'a>(all: &[&'a SimModel], picked: Option<&str>) -> Option<&'a SimModel> {
    let one = all.iter().find(|m| Some(m.id.as_str()) == picked);
    one.or(all.first()).copied()
}

/// The system picked while the model runs it, else its newest.
pub fn system<'a>(model: &'a SimModel, picked: Option<&str>) -> Option<&'a SimRuntime> {
    let one = model.runtimes.iter().find(|r| Some(r.id.as_str()) == picked);
    one.or(model.runtimes.first())
}

/// Where one that is on its way is. `pr`: the pull request whose build goes in.
pub fn coming(stage: Option<&Stage>, pr: Option<u64>, on: &str) -> String {
    match (stage, pr) {
        (None, _) => "Handing it to you…".into(),
        (Some(Stage::Failed), _) => "It didn’t open.".into(),
        (Some(Stage::Waiting), None) => format!("Waiting for a free simulator on {on}, ahead of agents…"),
        (_, None) => format!("Starting the iPhone on {on}…"),
        (Some(Stage::Installing), Some(pr)) => format!("Installing #{pr}’s build on {on}…"),
        (_, Some(pr)) => format!("Reading #{pr}’s build and starting the screen on {on}…"),
    }
}

/// What a slow one does meanwhile.
pub fn starting(kind: &Kind) -> &'static str {
    match kind {
        Kind::Ios => "Starting the simulator…",
        Kind::Android => "Starting the emulator…",
        Kind::Linux => "Starting the desktop…",
        Kind::Mac => "Opening the Mac’s screen…",
        _ => "Starting the browser…",
    }
}

/// The one a press opened: live, a person's own, of this kind, and not there before.
pub fn fresh<'a>(all: &'a [Session], kind: &Kind, before: &[String]) -> Option<&'a Session> {
    all.iter().find(|s| {
        super::Stands::of(s).is_live()
            && s.opened_by.is_some()
            && super::model::kind(s) == kind
            && !before.contains(&s.id)
    })
}

#[cfg(test)]
mod tests {
    use link::json::Json;
    use link::wire::Wire;

    use super::*;

    fn hosts(json: &str) -> Vec<Host> {
        let all = Json::parse_str(json).unwrap();
        Vec::<Host>::wire(all).unwrap()
    }

    fn host(id: &str, more: &str, checks: &str) -> String {
        format!(
            r#"{{"machineId":"{id}","name":"{id}","online":true,"hostsOthers":true,"roles":["agents","sessions"],
                "maxSessions":2,"sessionsLive":1,"maxSessionsWhy":"set","hosts":[{checks}]{more}}}"#
        )
    }

    const BROWSER: &str = r#"{"host":"browser","ready":true,"detail":"Chrome","idleMinutes":30}"#;

    #[test]
    fn a_browser_opens_where_its_bot_lives_and_a_desktop_anywhere() {
        let desk = r#"{"host":"desktop","ready":true,"detail":"Xvfb"}"#;
        let both = format!("{BROWSER},{desk}");
        let all = hosts(&format!(
            "[{},{},{}]",
            host("oak", "", &both),
            host("birch", r#","sessionsLive":2"#, &both).replacen(r#""sessionsLive":1,"#, "", 1),
            host("mini", r#","mac":{"on":true,"ready":true}"#, &both),
        ));
        let names = |kind| choices(&all, &kind, "birch").iter().map(|c| c.host.id.clone()).collect::<Vec<_>>();
        assert_eq!(names(Kind::Browser), ["birch"]);
        // The agents' Mac offers none of these, whatever its node says.
        assert_eq!(names(Kind::Linux), ["birch", "oak"]);
        let desks = choices(&all, &Kind::Linux, "birch");
        assert_eq!((desks[0].says(), desks[1].says()), ("Full · 2 of 2 in use".into(), "1 of 2 in use".into()));
        assert_eq!(chosen(&desks, None).unwrap().host.id, "oak");
        assert_eq!(chosen(&desks, Some("birch")).unwrap().host.id, "birch");
        assert_eq!(idle(Some(&all[0]), &Kind::Browser), "after 30 minutes idle");
        assert_eq!(idle(Some(&all[0]), &Kind::Linux), "once it sits idle");
    }

    #[test]
    fn a_kind_that_cant_open_says_why_from_the_nearest_computer_and_whom_to_ask() {
        let off = |word: &str| format!(r#"{{"host":"android","ready":false,"detail":"no kvm","off":"{word}"}}"#);
        let why = |list: &[String], kind| {
            why_not(&hosts(&format!("[{}]", list.join(","))), &kind, "oak").unwrap()
        };
        let one = why(&[host("oak", "", &off("unsupported"))], Kind::Android);
        assert_eq!((one.short, one.fix), ("No machine for it", Fix::Add));
        let one = why(&[host("oak", "", &off("unsupported")), host("elm", "", &off("off"))], Kind::Android);
        assert_eq!((one.says.as_str(), one.fix), ("Android emulators are off on elm until its fleetd is updated.", Fix::Update));
        let ada = ["Ada".to_string()];
        assert_eq!(asks(&one, &Kind::Android, &ada).unwrap(), "Ask Ada to update fleetd on elm.");
        let one = why(&[host("oak", "", &off("missing"))], Kind::Android);
        assert_eq!((one.says.as_str(), asks(&one, &Kind::Android, &ada)), ("oak: no kvm.", None));
        assert_eq!(why(&[host("oak", "", BROWSER)], Kind::Ios).short, "Needs a Mac");
        assert_eq!(why(&[], Kind::Browser).short, "No machine");
        let agents = host("oak", "", BROWSER).replace(r#","sessions""#, "");
        assert_eq!(why(&[agents], Kind::Browser).fix, Fix::Roles);
    }

    #[test]
    fn an_iphone_takes_a_simulator_of_the_mac() {
        let sims = r#"{"host":"ios","ready":true,"detail":"","sims":{"live":3,"max":3,"models":[
            {"id":"pad","name":"iPad Air","family":"ipad","runtimes":[]},
            {"id":"17","name":"iPhone 17","family":"iphone","runtimes":[{"id":"r2","name":"iOS 26.2"},{"id":"r1","name":"iOS 18.6"}]}]}}"#;
        let all = hosts(&format!("[{}]", host("mini", r#","mac":{"on":true,"ready":true}"#, sims)));
        let mac = choices(&all, &Kind::Ios, "oak")[0];
        assert!(mac.full());
        let models = models(mac.host);
        let first = model(&models, Some("gone")).unwrap();
        assert_eq!((first.name.as_str(), system(first, None).unwrap().name.as_str()), ("iPhone 17", "iOS 26.2"));
        assert_eq!(system(first, Some("r1")).unwrap().name, "iOS 18.6");
    }
}
