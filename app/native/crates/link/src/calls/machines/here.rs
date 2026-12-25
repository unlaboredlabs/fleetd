//! This computer as one of the workspace's machines: what it is already, and how it becomes one. That is what the
//! installer's own line does (site/install.sh --join): the workspace's build of fleetd, checked, put in place, and its
//! `fleetd init --join`, which enrolls the computer and keeps fleetd running on it. A computer that runs a workspace,
//! or is a machine of any, is never touched.
//!
//! The one-time code goes from the workspace's answer into the program that takes it: the page never has it.

use std::fs::{self, File};
use std::io::{self, Read as _, Write};
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;

use ring::digest::{Context, SHA256, digest};

use super::super::Desk;
use super::super::admin::Once;
use super::add::{How, Run, Standing, Step};
use super::{Area, Heard, Tag, trouble};
use crate::conn::{CALL_TIMEOUT, CallError};
use crate::json::{Json, Obj};
use crate::net::NetError;
use crate::seal::Secret;
use crate::wire::{Shape, Time, Wire};
use crate::{address, http, wire};

/// The run that adds this computer, among those the workspace makes.
pub const HERE: &str = "here";

/// What this computer is to a workspace.
#[derive(Clone, Debug, PartialEq)]
pub struct Here {
    /// The one on show runs on it.
    pub own: bool,
    pub holds: Holds,
    /// The machine it would be; empty when its name gives none.
    pub id: String,
}

/// What fleetd's folder here holds.
#[derive(Clone, Debug, PartialEq)]
pub enum Holds {
    Nothing,
    /// A workspace of its own.
    Workspace,
    /// A machine of the workspace at this address, if it says one.
    Machine { id: String, of: String },
}

wire! {
    About = "HubInfoOutput" { version "version": Option<String>, print "machineFingerprint": Option<String> }
    Pass = "MachineJoinOutput" { address "hubUrl": String, code "code": Once, commits_as "gitIdentity": Option<String> }
}

pub(super) fn shapes() -> Vec<Shape> {
    vec![About::shape(), Pass::shape()]
}

/// What a join needs of the computer and of the net.
pub(super) trait Outside: Send + Sync {
    /// fleetd's folder.
    fn folder(&self) -> PathBuf;
    /// What the system tells this computer from every other by.
    fn system_id(&self) -> Option<String>;
    fn name(&self) -> String;
    /// Another place the builds are at (FLEETD_BASE_URL).
    fn builds(&self) -> Option<String>;
    /// The answer's status; only a 200 has a body.
    fn fetch(&self, url: &str, most: u64, to: &mut dyn Write, stop: &dyn Fn() -> bool) -> Result<u16, NetError>;
    /// Runs it to its end; its exit code and what it printed.
    fn run(&self, program: &Path, args: &[&str], code: Option<&Secret>) -> (i32, String);
}

struct Real;

impl Outside for Real {
    fn folder(&self) -> PathBuf {
        let home = std::env::home_dir().unwrap_or_default();
        let set = std::env::var("FLEETD_HOME").ok();
        folder(set.as_deref(), &home, &std::env::current_dir().unwrap_or_default())
    }

    fn system_id(&self) -> Option<String> {
        if cfg!(target_os = "macos") {
            let mut ask = Command::new("/usr/sbin/ioreg");
            let out = ask.args(["-rd1", "-c", "IOPlatformExpertDevice"]).output().ok()?;
            return platform_id(&String::from_utf8_lossy(&out.stdout));
        }
        let files = ["/etc/machine-id", "/var/lib/dbus/machine-id"];
        files.iter().find_map(|file| fs::read_to_string(file).ok())
    }

    fn name(&self) -> String {
        rustix::system::uname().nodename().to_string_lossy().into_owned()
    }

    fn builds(&self) -> Option<String> {
        std::env::var("FLEETD_BASE_URL").ok()
    }

    fn fetch(&self, url: &str, most: u64, to: &mut dyn Write, stop: &dyn Fn() -> bool) -> Result<u16, NetError> {
        http::fetch(url, 0, most, to, stop).map(|got| got.status)
    }

    fn run(&self, program: &Path, args: &[&str], code: Option<&Secret>) -> (i32, String) {
        run(program, args, code).unwrap_or_else(|e| (127, e.to_string()))
    }
}

fn run(program: &Path, args: &[&str], code: Option<&Secret>) -> io::Result<(i32, String)> {
    let (mut said, says) = io::pipe()?;
    let mut command = Command::new(program);
    command.args(args).stdin(Stdio::null()).stdout(says.try_clone()?).stderr(says);
    if let Some(code) = code {
        command.env(CODE, code.words());
    }
    let mut child = command.spawn()?;
    // It holds the pipe's other end, which must close with the program.
    drop(command);
    let mut out = Vec::new();
    said.read_to_end(&mut out)?;
    let code = child.wait()?.code().unwrap_or(1);
    Ok((code, String::from_utf8_lossy(&out).into_owned()))
}

/// Where fleetd takes a join's code: only this person reads what a program started with, and anyone here its arguments.
const CODE: &str = "FLEETD_JOIN_CODE";
const RELEASES: &str = "https://github.com/unlaboredlabs/fleetd/releases/download";
/// No list of a release is longer, and no build bigger.
const LIST_MOST: u64 = 1024 * 1024;
const BUILD_MOST: u64 = 1024 * 1024 * 1024;

/// fleetd's folder, as fleetd itself finds it.
fn folder(set: Option<&str>, home: &Path, at: &Path) -> PathBuf {
    match set {
        None | Some("") => home.join(".fleetd"),
        Some("~") => home.into(),
        Some(set) => match set.strip_prefix("~/") {
            Some(rest) => home.join(rest),
            None => at.join(set),
        },
    }
}

/// `"IOPlatformUUID" = "…"`
fn platform_id(said: &str) -> Option<String> {
    let (_, rest) = said.split_once("\"IOPlatformUUID\"")?;
    let rest = rest.trim_start().strip_prefix('=')?.trim_start().strip_prefix('"')?;
    rest.split_once('"').map(|(id, _)| id.into())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The computer's mark, as fleetd makes it: what the workspace says its own computer has.
fn print(system_id: &str) -> Option<String> {
    let id = system_id.trim();
    (!id.is_empty()).then(|| hex(digest(&SHA256, format!("fleetd machine {id}").as_bytes()).as_ref()))
}

/// The machine a computer of this name is, as `fleetd init` names it.
fn id_of(name: &str) -> String {
    let name = name.rsplit('@').next().unwrap_or_default();
    let label = name.split('.').next().unwrap_or_default().to_lowercase();
    let mut id = String::new();
    let mut odd = false;
    for c in label.chars() {
        let fits = c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-';
        if fits || !odd {
            id.push(if fits { c } else { '-' });
        }
        odd = !fits;
    }
    id.trim_matches('-').chars().take(32).collect()
}

/// What this computer is, next to the workspace whose own has the mark `theirs`.
fn look(of: &dyn Outside, theirs: Option<&str>) -> Here {
    let ours = of.system_id().and_then(|id| print(&id));
    Here {
        own: ours.is_some() && ours.as_deref() == theirs,
        holds: holds(&of.folder()),
        id: id_of(&of.name()),
    }
}

fn holds(folder: &Path) -> Holds {
    let hub = folder.join("hub");
    if hub.join("hub.sqlite").exists() || hub.join("setup.json").exists() {
        return Holds::Workspace;
    }
    let node = fs::read(folder.join("node/node.json")).unwrap_or_default();
    let node = Json::parse(&node);
    let word = |key| node.and_then(|n| n.get(key)).and_then(Json::str).map(|w| w.into_owned());
    let enrolled = node.and_then(|n| n.get("enrolled")).and_then(Json::bool) == Some(true);
    match word("machineId").filter(|_| enrolled) {
        Some(id) => Holds::Machine { id, of: word("hub").unwrap_or_default() },
        None => Holds::Nothing,
    }
}

/// Why it isn't joined.
fn refusal(here: &Here) -> Option<String> {
    if here.own {
        return Some("This computer runs the workspace, and the workspace already lets agents work on it; nothing was changed here.".into());
    }
    let (id, of) = match &here.holds {
        Holds::Nothing => return None,
        Holds::Workspace => return Some("This computer runs a different workspace, so it can't join this one too; nothing was changed here.".into()),
        Holds::Machine { id, of } => (id, of),
    };
    let of = if of.is_empty() { "a workspace".into() } else { format!("the workspace at {of}") };
    Some(format!("This computer is already part of {of} as {id}; nothing was changed."))
}

/// The build for this computer, as releases name it.
fn asset(os: &str, cpu: &str) -> Option<String> {
    let os = match os {
        "macos" => "darwin",
        "linux" => "linux",
        _ => return None,
    };
    let cpu = match cpu {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return None,
    };
    Some(format!("fleetd-bun-{os}-{cpu}"))
}

/// `0.9.4+20261123.5877c50`: a published build, which the edge release holds too.
fn published(version: &str) -> bool {
    let version = version.trim();
    let Some((core, build)) = version.strip_prefix('v').unwrap_or(version).split_once('+') else {
        return false;
    };
    let number = |n: &str| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit());
    let day = build.split('.').next().unwrap_or_default();
    core.split('.').count() == 3 && core.split('.').all(number) && day.len() == 8 && number(day)
}

/// Where the build of this version is, and whether that is the edge release, which moves on.
fn release(version: &str, set: Option<&str>) -> (String, bool) {
    if let Some(set) = set.filter(|set| address::file(set).is_some()) {
        return (set.into(), false);
    }
    let edge = version.contains("-edge.") || version.contains("-nightly.") || published(version);
    let name = if edge { "edge".into() } else { format!("v{version}") };
    (format!("{RELEASES}/{name}"), edge)
}

fn is_sum(word: &str) -> bool {
    word.len() == 64 && word.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// What SHA256SUMS has for it: `<hex>  <name>`, or `<hex> *<name>`.
fn sum_of(list: &str, asset: &str) -> Option<String> {
    list.lines().find_map(|line| {
        let mut words = line.split_whitespace();
        let (sum, name) = (words.next()?, words.next()?);
        (name.strip_prefix('*').unwrap_or(name) == asset && is_sum(sum)).then(|| sum.into())
    })
}

/// A build that is here, and not yet in place.
pub struct Build {
    file: PathBuf,
    sum: String,
    /// What it should be, and what says so.
    expected: Option<String>,
    by: &'static str,
}

/// Writes to a file and sums it up on the way.
struct Summed(File, Context);

impl Write for Summed {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let n = self.0.write(bytes)?;
        self.1.update(&bytes[..n]);
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

fn unreached(url: &str, why: NetError) -> String {
    let host = url.split('/').nth(2).unwrap_or(url);
    match why {
        NetError::Refused => format!("{host} refused the connection"),
        NetError::NotFound => format!("{host} wasn't found"),
        NetError::TimedOut => format!("{host} didn't answer in time"),
        NetError::NoRoute => format!("there is no way to {host}"),
        NetError::Reset => format!("{host} ended the connection"),
        NetError::Tls(why) => format!("{host} isn't trusted: {why}"),
        NetError::NotHttp => format!("{host} gave an answer that isn't one of a release"),
        NetError::Status(status) => format!("{url} answered {status}"),
        NetError::Other(why) => why,
    }
}

/// Fetches fleetd for this computer next to where it goes. Of the edge release the build's own copy is taken, which
/// stays when the release moves on, so its sum and its bytes are always one build's.
fn get(of: &dyn Outside, version: &str, asset: &str, stop: &dyn Fn() -> bool) -> Result<Build, String> {
    let failed = |why: String| format!("Couldn't download fleetd: {why}. Check this computer's connection, then try again.");
    let fetch = |url: &str, most: u64, to: &mut dyn Write| match of.fetch(url, most, to, stop) {
        Ok(200) => Ok(()),
        Ok(status) => Err(NetError::Status(status)),
        Err(why) => Err(why),
    };
    let (base, edge) = release(version, of.builds().as_deref());
    let base = base.trim_end_matches('/');
    let mut pinned = None;
    if edge {
        let (url, mut list) = (format!("{base}/release.json"), Vec::new());
        fetch(&url, LIST_MOST, &mut list).map_err(|why| failed(unreached(&url, why)))?;
        let sum = Json::parse(&list).and_then(|j| j.get("sha256")?.get(asset)?.str());
        pinned = sum.map(|s| s.into_owned()).filter(|s| is_sum(s));
    }
    let (expected, by, name) = match pinned {
        Some(sum) => {
            let name = format!("{asset}-{}", &sum[..16]);
            (Some(sum), "release.json", name)
        }
        None => {
            let (url, mut list) = (format!("{base}/SHA256SUMS"), Vec::new());
            fetch(&url, LIST_MOST, &mut list).map_err(|why| match why {
                NetError::Status(404) if !edge && base.starts_with(RELEASES) => format!("There is no release for v{version}, the version the workspace runs (a build from source?), so there is no build to match it. Run a released fleetd on the workspace, then try again."),
                why => failed(unreached(&url, why)),
            })?;
            (sum_of(&String::from_utf8_lossy(&list), asset), "SHA256SUMS", asset.into())
        }
    };
    let folder = of.folder().join("bin");
    let file = folder.join("fleetd.new");
    let made = fs::create_dir_all(&folder).and_then(|()| {
        // One left from before, whatever it is, isn't written through.
        let _ = fs::remove_file(&file);
        File::create_new(&file)
    });
    let made = made.map_err(|e| format!("Couldn't put fleetd in {}: {e}", folder.display()))?;
    let mut to = Summed(made, Context::new(&SHA256));
    let url = format!("{base}/{name}");
    if let Err(why) = fetch(&url, BUILD_MOST, &mut to) {
        let _ = fs::remove_file(&file);
        return Err(failed(unreached(&url, why)));
    }
    Ok(Build { file, sum: hex(to.1.finish().as_ref()), expected, by })
}

impl Build {
    /// Why it isn't installed.
    fn wrong(&self, asset: &str) -> Option<String> {
        match &self.expected {
            Some(sum) if *sum == self.sum => None,
            Some(sum) => Some(format!("{asset} doesn't match {} (expected {sum}, got {}); nothing was installed.", self.by, self.sum)),
            None => Some(format!("The release lists no {asset}, so there is nothing to check it against; nothing was installed.")),
        }
    }

    /// Never written into a program that runs: the new one takes its name.
    fn put(&self) -> Result<PathBuf, String> {
        let folder = self.file.parent().unwrap_or(Path::new("/"));
        let program = folder.join("fleetd");
        let put = fs::set_permissions(&self.file, fs::Permissions::from_mode(0o755));
        let put = put.and_then(|()| fs::rename(&self.file, &program));
        put.map(|()| program).map_err(|e| format!("Couldn't put fleetd in {}: {e}", folder.display()))
    }
}

/// How the program's own join went.
fn enroll(of: &dyn Outside, program: &Path, pass: &Pass, code: &Secret, id: &str) -> (i32, String) {
    let mut args = vec!["init", "--join", &pass.address];
    // An older workspace's build reads the code nowhere else.
    let reads = of.run(program, &["help"], None).1.contains(CODE);
    if !reads {
        args.extend(["--code", code.words()]);
    }
    args.extend(["--machine-id", id]);
    if let Some(who) = pass.commits_as.as_deref().filter(|who| !who.is_empty()) {
        args.extend(["--git-identity", who]);
    }
    let (ended, said) = of.run(program, &args, reads.then_some(code));
    let lines: Vec<&str> = said.trim().lines().collect();
    let last = lines[lines.len().saturating_sub(15)..].join("\n");
    let last = if code.is_empty() { last } else { last.replace(code.words(), "…") };
    (ended, last)
}

// The join, step by step

/// What came back to a join.
pub enum Went {
    /// The workspace said which computer it runs on, and which fleetd.
    Asked,
    Looked(Here, Option<String>),
    /// Its code.
    Passed,
    Got(Result<Build, String>),
    Put(Result<PathBuf, String>),
    Ran(i32, String),
}

struct Join {
    run: Run,
    /// The step it is in.
    at: usize,
    asset: Option<String>,
    version: String,
    pass: Option<(Pass, Secret)>,
    /// Gone with the join: a download ends.
    lives: Arc<()>,
}

pub(super) struct Mine {
    of: Arc<dyn Outside>,
    join: Option<Join>,
}

impl Default for Mine {
    fn default() -> Self {
        Mine { of: Arc::new(Real), join: None }
    }
}

fn step(title: String) -> Step {
    Step { title, state: Standing::Planned, command: None, output: None }
}

impl Join {
    fn new(id: String) -> Join {
        let asset = asset(std::env::consts::OS, std::env::consts::ARCH);
        let steps = vec![
            step("check that this computer isn't part of a workspace yet".into()),
            step("get a one-time code from the workspace".into()),
            step(format!("download {}", asset.as_deref().unwrap_or("fleetd"))),
            step("check it against the release's checksum".into()),
            step("put it in place".into()),
            step("join the workspace and start fleetd in the background".into()),
        ];
        let run = Run {
            id: HERE.into(),
            machine: id,
            host: None,
            state: How::Running,
            steps,
            notes: Vec::new(),
            message: None,
            fix: None,
            signed: false,
            started: Time(0),
        };
        Join { run, at: 0, asset, version: String::new(), pass: None, lives: Arc::new(()) }
    }

    /// The step it is in ends well, and the next begins.
    fn next(&mut self, desk: &mut dyn Desk<Area>) {
        self.run.steps[self.at].state = Standing::Done;
        self.at += 1;
        match self.run.steps.get_mut(self.at) {
            Some(step) => step.state = Standing::Running,
            None => self.run.state = How::Done,
        }
        self.says(desk);
    }

    fn fail(&mut self, desk: &mut dyn Desk<Area>, why: String, said: Option<String>) {
        let step = &mut self.run.steps[self.at];
        (step.state, step.output) = (Standing::Failed, said);
        (self.run.state, self.run.message) = (How::Failed, Some(why));
        self.pass = None;
        self.says(desk);
    }

    fn says(&self, desk: &mut dyn Desk<Area>) {
        desk.say(Heard::Run(self.run.clone()));
    }
}

impl Mine {
    /// What this computer is, for a workspace whose own has this mark.
    pub fn look(&self, desk: &mut dyn Desk<Area>, about: Option<Json<'_>>) {
        let (of, theirs) = (self.of.clone(), about.and_then(About::wire).and_then(|a| a.print));
        desk.aside("here", Box::new(move || Tag::Here(look(&*of, theirs.as_deref()))));
    }

    /// Joins it as this machine, once at a time.
    pub fn join(&mut self, desk: &mut dyn Desk<Area>, id: String) {
        if self.join.as_ref().is_some_and(|j| j.run.state == How::Running) {
            return;
        }
        let join = self.join.insert(Join::new(id));
        join.run.steps[0].state = Standing::Running;
        join.says(desk);
        if join.asset.is_none() {
            let (os, cpu) = (std::env::consts::OS, std::env::consts::ARCH);
            let why = format!("fleetd has no build for {os} on {cpu}: it runs on macOS and Linux, x64 or arm64.");
            return join.fail(desk, why, None);
        }
        desk.call("hub_info", "{}", CALL_TIMEOUT, Tag::Join(Went::Asked));
    }

    /// The workspace's answer to a join.
    pub fn answer(&mut self, desk: &mut dyn Desk<Area>, went: &Went, got: Result<Json<'_>, CallError>) {
        let Some(join) = self.join.as_mut().filter(|j| j.run.state == How::Running) else { return };
        let got = got.map_err(trouble);
        if matches!(went, Went::Asked) {
            let about = match got {
                Ok(it) => About::wire(it),
                Err(why) => {
                    let why = format!("Couldn't ask the workspace which computer it runs on: {} Try again once it answers.", why.message);
                    return join.fail(desk, why, None);
                }
            };
            let (version, theirs) = about.map_or((None, None), |a| (a.version, a.print));
            let of = self.of.clone();
            let look = move || Tag::Join(Went::Looked(look(&*of, theirs.as_deref()), version));
            return desk.aside("join", Box::new(look));
        }
        let pass = match got {
            Ok(it) => Pass::wire(it),
            Err(why) => {
                let fix = why.fix.map(|fix| format!(" {fix}")).unwrap_or_default();
                return join.fail(desk, format!("{}{fix}", why.message), None);
            }
        };
        let Some(mut pass) = pass else {
            let why = "The workspace's answer had no address or code. Update the workspace, then try again.";
            return join.fail(desk, why.into(), None);
        };
        let code = Secret::from(std::mem::take(&mut pass.code.0));
        join.pass = Some((pass, code));
        join.next(desk);
        let (of, version, lives) = (self.of.clone(), join.version.clone(), Arc::downgrade(&join.lives));
        let asset = join.asset.clone().unwrap_or_default();
        let gone = move || lives.strong_count() == 0;
        desk.aside("join", Box::new(move || Tag::Join(Went::Got(get(&*of, &version, &asset, &gone)))));
    }

    /// What was done here for a join.
    pub fn back(&mut self, desk: &mut dyn Desk<Area>, went: Went) {
        let Some(join) = self.join.as_mut().filter(|j| j.run.state == How::Running) else { return };
        match went {
            Went::Asked | Went::Passed => {}
            Went::Looked(here, version) => {
                if let Some(why) = refusal(&here) {
                    return join.fail(desk, why, None);
                }
                // Asked before the code, which is good for a few minutes and one machine.
                let Some(version) = version else {
                    let why = "The workspace didn't say which fleetd it runs, so there is no build to match it. Try again once it answers.";
                    return join.fail(desk, why.into(), None);
                };
                join.version = version;
                join.next(desk);
                let input = Obj::new().str("machineId", &join.run.machine).end();
                desk.call("machine_join", &input, CALL_TIMEOUT, Tag::Join(Went::Passed));
            }
            Went::Got(Err(why)) | Went::Put(Err(why)) => join.fail(desk, why, None),
            Went::Got(Ok(build)) => {
                join.next(desk);
                if let Some(why) = build.wrong(join.asset.as_deref().unwrap_or_default()) {
                    let _ = fs::remove_file(&build.file);
                    return join.fail(desk, why, None);
                }
                join.next(desk);
                desk.aside("join", Box::new(move || Tag::Join(Went::Put(build.put()))));
            }
            Went::Put(Ok(program)) => {
                join.run.steps[join.at].output = Some(program.to_string_lossy().into_owned());
                join.next(desk);
                let Some((pass, code)) = join.pass.take() else { return };
                let (of, id) = (self.of.clone(), join.run.machine.clone());
                desk.aside("join", Box::new(move || {
                    let (ended, said) = enroll(&*of, &program, &pass, &code, &id);
                    Tag::Join(Went::Ran(ended, said))
                }));
            }
            Went::Ran(0, _) => join.next(desk),
            Went::Ran(ended, said) => {
                let why = format!("fleetd init --join stopped (exit {ended}). Its output says why; once that's fixed, try again for a new code.");
                join.fail(desk, why, Some(said));
            }
        }
    }
}

#[cfg(test)]
#[path = "tests/here.rs"]
mod tests;
