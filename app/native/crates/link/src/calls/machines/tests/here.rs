use std::sync::Mutex;

use super::super::super::trial::Trial;
use super::super::{Ask, What};
use super::*;

/// A computer and a net made up in a folder of its own.
#[derive(Default)]
struct Made {
    folder: Folder,
    builds: Option<String>,
    /// What each address answers.
    files: Vec<(String, Vec<u8>)>,
    /// What the program's help says, and how its join ends.
    help: &'static str,
    ends: (i32, String),
    fetched: Mutex<Vec<String>>,
    /// Each run's arguments, and the code it was handed.
    ran: Mutex<Vec<(String, Option<String>)>>,
}

impl Outside for Made {
    fn folder(&self) -> PathBuf {
        self.folder.to_path_buf()
    }
    fn system_id(&self) -> Option<String> {
        Some("abc\n".into())
    }
    fn name(&self) -> String {
        "Mara's Laptop.local".into()
    }
    fn builds(&self) -> Option<String> {
        self.builds.clone()
    }
    fn fetch(&self, url: &str, _: u64, to: &mut dyn Write, _: &dyn Fn() -> bool) -> Result<u16, NetError> {
        self.fetched.lock().unwrap().push(url.into());
        let Some((_, body)) = self.files.iter().find(|(at, _)| at == url) else { return Ok(404) };
        to.write_all(body)?;
        Ok(200)
    }
    fn run(&self, program: &Path, args: &[&str], code: Option<&Secret>) -> (i32, String) {
        assert_eq!(fs::read(program).unwrap(), BUILD, "what runs is what was checked");
        assert_eq!(fs::metadata(program).unwrap().permissions().mode() & 0o777, 0o755);
        if args == ["help"] {
            return (0, self.help.into());
        }
        self.ran.lock().unwrap().push((args.join(" "), code.map(|c| c.words().into())));
        self.ends.clone()
    }
}

/// Gone with its test.
#[derive(Default)]
struct Folder(PathBuf);

impl std::ops::Deref for Folder {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.0
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        if !self.0.as_os_str().is_empty() {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
}

const BUILD: &[u8] = b"a build of fleetd";
const EDGE: &str = "https://github.com/unlaboredlabs/fleetd/releases/download/edge";
const PASS: &str = r#"{"line":"curl … | sh","code":"join-code","expiresAt":"2026-01-01T00:00:00Z","machineId":"mara-s-laptop","hubUrl":"https://devbox.example","gitIdentity":"Mara <mara@example.com>"}"#;

fn sum() -> String {
    hex(digest(&SHA256, BUILD).as_ref())
}

fn name() -> String {
    asset(std::env::consts::OS, std::env::consts::ARCH).unwrap()
}

fn made() -> Made {
    let folder = std::env::temp_dir().join(format!("fleetd-here-{}", crate::space::random_id()));
    fs::create_dir_all(&folder).unwrap();
    Made { folder: Folder(folder), help: "… FLEETD_JOIN_CODE …", ..Made::default() }
}

/// The edge release as it is published: the plain name already holds a newer build.
fn edge() -> Made {
    let (name, sum) = (name(), sum());
    let list = format!(r#"{{"cliVersion":"0.9.5+20261224.abc","sha256":{{"{name}":"{sum}"}}}}"#);
    let files = vec![
        (format!("{EDGE}/release.json"), list.into_bytes()),
        (format!("{EDGE}/{name}-{}", &sum[..16]), BUILD.to_vec()),
        (format!("{EDGE}/{name}"), b"another build".to_vec()),
    ];
    Made { files, ..made() }
}

fn trial(of: Made) -> (Trial<Area>, Arc<Made>) {
    let (of, mut t) = (Arc::new(of), Trial::<Area>::default());
    t.area.here = Mine { of: of.clone(), join: None };
    (t, of)
}

/// Asks to join, with the workspace of this version on another computer, and goes on until it ends.
fn joins(of: Made, version: &str) -> (Run, Trial<Area>, Arc<Made>) {
    let (mut t, of) = trial(of);
    t.ask(Ask::Join("mara-s-laptop".into()));
    t.answer("hub_info", &format!(r#"{{"version":"{version}","machineFingerprint":"other"}}"#));
    t.back();
    if t.table.calls.iter().any(|c| c.0 == "machine_join") {
        assert_eq!(t.answer("machine_join", PASS), r#"{"machineId":"mara-s-laptop"}"#);
    }
    while !t.table.later.is_empty() {
        t.back();
    }
    (last(&t), t, of)
}

fn last(t: &Trial<Area>) -> Run {
    let said = t.table.said.iter().rev();
    said.filter_map(|h| if let Heard::Run(run) = h { Some(run.clone()) } else { None }).next().unwrap()
}

fn states(run: &Run) -> String {
    let letter = |s: &Step| match s.state {
        Standing::Done => 'd',
        Standing::Failed => 'f',
        Standing::Running => 'r',
        _ => '.',
    };
    run.steps.iter().map(letter).collect()
}

#[test]
fn it_joins_with_the_build_the_release_pinned_and_a_code_nobody_sees() {
    let (run, t, of) = joins(edge(), "0.9.4+20261223.5877c50");
    assert_eq!((states(&run).as_str(), run.state.clone()), ("dddddd", How::Done));
    assert_eq!((run.id.as_str(), run.machine.as_str()), (HERE, "mara-s-laptop"));
    let ran = of.ran.lock().unwrap().clone();
    let args = "init --join https://devbox.example --machine-id mara-s-laptop --git-identity Mara <mara@example.com>";
    assert_eq!(ran, [(args.into(), Some("join-code".into()))]);
    assert!(!of.folder.join("bin/fleetd.new").exists());
    let said = format!("{:?}", t.table.said);
    assert!(!said.contains("join-code"), "{said}");
    // Each step was on show.
    let runs = t.table.said.iter().filter(|h| matches!(h, Heard::Run(_))).count();
    assert_eq!(runs, 7);
}

#[test]
fn an_older_build_takes_the_code_as_an_argument_and_a_failed_join_says_why() {
    let of = Made { help: "usage", ends: (3, format!("{}no systemd for join-code\n", "line\n".repeat(20))), ..edge() };
    let (run, _, of) = joins(of, "0.0.0-edge.202612231200.1");
    let ran = of.ran.lock().unwrap().clone();
    assert!(ran[0].0.contains("--code join-code --machine-id") && ran[0].1.is_none());
    assert_eq!(states(&run), "dddddf");
    assert!(run.message.unwrap().starts_with("fleetd init --join stopped (exit 3)."));
    let said = run.steps[5].output.clone().unwrap();
    assert_eq!(said.lines().count(), 15);
    assert!(said.ends_with("no systemd for …"), "{said}");
}

#[test]
fn nothing_is_installed_that_does_not_match_its_release() {
    let base = "https://github.com/unlaboredlabs/fleetd/releases/download/v0.9.4";
    let with = |sums: String| {
        let files = vec![(format!("{base}/SHA256SUMS"), sums.into_bytes()), (format!("{base}/{}", name()), BUILD.to_vec())];
        joins(Made { files, ..made() }, "0.9.4")
    };
    let (run, _, of) = with(format!("{}  {}\n", "0".repeat(64), name()));
    assert_eq!(states(&run), "dddf..");
    assert!(run.message.unwrap().contains("doesn't match SHA256SUMS"));
    assert_eq!(fs::read_dir(of.folder.join("bin")).unwrap().count(), 0);
    let (run, ..) = with(format!("{}  another\n", sum()));
    assert!(run.message.unwrap().starts_with("The release lists no "));
    let (run, _, of) = with(format!("{} *{}\n", sum(), name()));
    assert_eq!((states(&run).as_str(), of.ran.lock().unwrap().len()), ("dddddd", 1));
    let (run, ..) = joins(made(), "0.9.4");
    assert_eq!(states(&run), "ddf...");
    assert!(run.message.unwrap().starts_with("There is no release for v0.9.4,"));
}

#[test]
fn a_computer_that_has_a_part_in_a_workspace_is_left_alone() {
    let holding = |file: &str, words: &str| {
        let of = edge();
        fs::create_dir_all(of.folder.join(file).parent().unwrap()).unwrap();
        fs::write(of.folder.join(file), words).unwrap();
        joins(of, "0.9.4")
    };
    let node = r#"{"enrolled":true,"machineId":"laptop","hub":"https://other.example"}"#;
    for (file, words, why) in [
        ("hub/hub.sqlite", "", "This computer runs a different workspace,"),
        ("hub/setup.json", "{}", "This computer runs a different workspace,"),
        ("node/node.json", node, "This computer is already part of the workspace at https://other.example as laptop;"),
    ] {
        let (run, t, of) = holding(file, words);
        assert_eq!(states(&run), "f.....");
        assert!(run.message.as_deref().unwrap().starts_with(why), "{:?}", run.message);
        assert!(t.table.calls.is_empty() && of.fetched.lock().unwrap().is_empty() && !of.folder.join("bin").exists());
    }
    // One that was only begun is none.
    let (run, ..) = holding("node/node.json", r#"{"enrolled":false,"machineId":"laptop"}"#);
    assert_eq!(states(&run), "ddf...");

    // The workspace's own, whatever its folder holds.
    let (mut t, _) = trial(edge());
    t.ask(Ask::Join("devbox".into()));
    t.answer("hub_info", &format!(r#"{{"version":"0.9.4","machineFingerprint":"{}"}}"#, print("abc").unwrap()));
    t.back();
    assert!(last(&t).message.unwrap().starts_with("This computer runs the workspace,") && t.table.calls.is_empty());
}

#[test]
fn a_join_that_the_workspace_refuses_can_be_asked_for_again() {
    let (mut t, _) = trial(edge());
    let refused = |message: &str| CallError { code: "x".into(), message: message.into(), fix: Some("Ask an admin.".into()), reason: None };
    t.ask(Ask::Join("laptop".into()));
    t.ask(Ask::Join("laptop".into()));
    assert_eq!(t.table.calls.len(), 1, "once at a time");
    t.refuse("hub_info", refused("It is starting."));
    assert_eq!(last(&t).message.unwrap(), "Couldn't ask the workspace which computer it runs on: It is starting. Try again once it answers.");
    t.ask(Ask::Join("laptop".into()));
    t.answer("hub_info", r#"{"version":"0.9.4"}"#);
    t.back();
    t.refuse("machine_join", refused("Only admins add machines."));
    let run = last(&t);
    assert_eq!((states(&run).as_str(), run.message.as_deref()), ("df....", Some("Only admins add machines. Ask an admin.")));
}

#[test]
fn what_this_computer_is_is_looked_up_when_it_is_on_show() {
    let (mut t, of) = trial(made());
    t.ask(Ask::Show(vec![What::Here]));
    t.answer("hub_info", &format!(r#"{{"machineFingerprint":"{}"}}"#, print("abc").unwrap()));
    t.back();
    let here = Here { own: true, holds: Holds::Nothing, id: "mara-s-laptop".into() };
    assert_eq!(t.table.said, [Heard::Here(here)]);
    fs::create_dir_all(of.folder.join("node")).unwrap();
    fs::write(of.folder.join("node/node.json"), r#"{"enrolled":true,"machineId":"laptop"}"#).unwrap();
    let here = look(&*of, None);
    assert_eq!((here.own, here.holds), (false, Holds::Machine { id: "laptop".into(), of: String::new() }));
}

#[test]
fn names_marks_and_places_are_as_fleetd_makes_them() {
    for (name, id) in [("Mara's-MacBook.local", "mara-s-macbook"), ("me@devbox.example", "devbox"), ("--", ""), ("ÆØ", "")] {
        assert_eq!(id_of(name), id);
    }
    assert_eq!(id_of(&"a".repeat(40)).len(), 32);
    let said = "    \"IOPlatformSerialNumber\" = \"X\"\n    \"IOPlatformUUID\" = \"12-AB\"\n";
    assert_eq!(platform_id(said).as_deref(), Some("12-AB"));
    assert_eq!(print("  "), None);
    let at = |set| folder(set, Path::new("/home/mara"), Path::new("/work"));
    assert_eq!(at(None), Path::new("/home/mara/.fleetd"));
    assert_eq!(at(Some("")), Path::new("/home/mara/.fleetd"));
    assert_eq!(at(Some("~")), Path::new("/home/mara"));
    assert_eq!(at(Some("~/lab")), Path::new("/home/mara/lab"));
    assert_eq!(at(Some("lab")), Path::new("/work/lab"));
    let of = |version| release(version, None).0;
    assert_eq!(of("0.9.4+20261123.5877c50"), EDGE);
    assert_eq!(of("0.0.0-nightly.202610061056"), EDGE);
    assert!(of("0.9.4").ends_with("/v0.9.4") && of("0.9.4+local").ends_with("/v0.9.4+local"));
    let set = |to| release("0.9.4", Some(to)).0;
    assert_eq!(set("http://127.0.0.1:9000/b"), "http://127.0.0.1:9000/b");
    assert!(set("http://lab.example/b").ends_with("/v0.9.4"), "a build from there could be anyone's");
}

#[test]
fn a_program_is_handed_the_code_where_only_it_reads_it() {
    let (ended, said) = run(Path::new("/bin/sh"), &["-c", "echo out; echo err >&2; echo $FLEETD_JOIN_CODE; exit 4"], Some(&Secret::new("c"))).unwrap();
    assert_eq!((ended, said.as_str()), (4, "out\nerr\nc\n"));
}
