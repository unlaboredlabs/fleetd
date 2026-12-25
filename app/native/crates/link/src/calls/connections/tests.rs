use std::cell::RefCell;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::mpsc::{Receiver, channel};

use super::*;
use crate::calls::trial::Trial;

/// The workspace's own key; nobody has its other half.
const HUB: &str = "L+V9o0fNYkMVKNqsX7spBzD/9oSvxM/C7ZCZX1jLO3Q=";

thread_local! {
    static OPENED: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

fn trial() -> Trial<Area> {
    OPENED.take();
    let mut t = Trial::<Area>::default();
    t.area.open = |url| OPENED.with_borrow_mut(|all| all.push(url.into()));
    t.area.wait = Duration::from_millis(20);
    t
}

fn opened() -> String {
    OPENED.with_borrow_mut(Vec::pop).expect("a page in the browser")
}

/// A browser: asks for `url` with this cookie, on a thread of its own.
fn visit(url: &str, cookie: &str) -> Receiver<String> {
    let (tx, rx) = channel();
    let rest = url.strip_prefix("http://").expect("this computer's own");
    let (host, path) = rest.split_at(rest.find('/').unwrap());
    let ask = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n");
    let mut to = TcpStream::connect(host).unwrap();
    std::thread::spawn(move || {
        to.write_all(ask.as_bytes()).unwrap();
        let mut said = String::new();
        let _ = to.read_to_string(&mut said);
        let _ = tx.send(said);
    });
    rx
}

/// What it waits for next, if it does.
fn work(t: &mut Trial<Area>) {
    if t.table.later.is_empty() {
        std::thread::sleep(Duration::from_millis(5));
    } else {
        t.back();
    }
}

/// What the browser is told, the area at work meanwhile.
fn told(t: &mut Trial<Area>, from: &Receiver<String>) -> String {
    for _ in 0..500 {
        if let Ok(said) = from.try_recv() {
            return said;
        }
        work(t);
    }
    panic!("the browser was never answered");
}

/// Works until `tool` is called.
fn until(t: &mut Trial<Area>, tool: &str) {
    for _ in 0..500 {
        if t.table.calls.iter().any(|c| c.0 == tool) {
            return;
        }
        work(t);
    }
    panic!("{tool} was never called");
}

fn header<'a>(answer: &'a str, name: &str) -> &'a str {
    let line = answer.lines().find_map(|l| l.strip_prefix(name)?.strip_prefix(": "));
    line.unwrap_or_else(|| panic!("no {name}: {answer}"))
}

fn server(name: &str, more: &str) -> String {
    format!(
        r#"{{"name":"{name}","scope":{{"kind":"global"}},"enabled":true,"roles":{{"lead":true,"reviewers":true,"writers":true}},"transport":{{"type":"http","url":"https://mcp.{name}.example/mcp"}},"env":[],"headers":[],"updatedAt":"2026-12-01T10:00:00Z"{more}}}"#
    )
}
fn servers(all: &[String]) -> String {
    let google = r#"{"available":true,"needsKey":false,"several":true}"#;
    format!(r#"{{"global":[{}],"projects":[],"google":{google}}}"#, all.join(","))
}
fn oauth(status: &str, more: &str) -> String {
    format!(r#","oauth":{{"status":"{status}","issuer":"https://login.notion.example","missing":[]{more}}}"#)
}

/// Lists the servers, as a page of them does.
fn show(t: &mut Trial<Area>, all: &[String]) {
    t.ask(Ask::Show(What::Servers));
    t.answer("mcp_servers_get", &servers(all));
}

fn steps(t: &Trial<Area>) -> Vec<Step> {
    let of = |h: &Heard| match h {
        Heard::Signing(Some(s)) => Some(s.step.clone()),
        _ => None,
    };
    t.table.said.iter().filter_map(of).collect()
}
fn signing(t: &Trial<Area>) -> Signing {
    let of = |h: &Heard| match h {
        Heard::Signing(Some(s)) => Some(s.clone()),
        _ => None,
    };
    t.table.said.iter().rev().find_map(of).expect("a sign-in")
}

const PAGE: &str = r#"{"authorizeUrl":"https://login.notion.example/authorize?state=s","redirectUri":"https://fleetd.dev/oauth/x"}"#;

#[test]
fn a_list_is_read_when_shown_and_when_it_changed() {
    let mut t = trial();
    t.connected(false);
    t.event(r#"{"type":"mcp.oauth","data":{}}"#);
    assert!(t.table.calls.is_empty(), "nothing is read that isn't shown");
    show(&mut t, &[server("notion", "")]);
    let Some(Heard::Servers(Ok(all))) = t.table.said.last() else { panic!() };
    assert!(all.team[0].bots.is_none() && all.google.as_ref().unwrap().available);
    t.event(r#"{"type":"mcp.oauth","data":{}}"#);
    t.event(r#"{"type":"mcp.oauth","data":{}}"#);
    // One on its way, and one after it for what came meanwhile.
    t.answer("mcp_servers_get", &servers(&[]));
    t.answer("mcp_servers_get", &servers(&[]));
    assert!(t.table.calls.is_empty());
    t.connected(true);
    t.refuse("mcp_servers_get", CallError::offline());
    assert!(matches!(t.table.said.last(), Some(Heard::Servers(Err(why))) if &*why.code == "offline"));
    assert!(t.table.kept.is_empty(), "a plain header may be an old key");
}

#[test]
fn a_server_is_sent_whole_with_one_thing_changed() {
    let headers = r#","headers":[{"name":"X-Team","kind":"plain","value":"core"},{"name":"Authorization","kind":"vault","itemId":"i1","field":"token","prefix":"Bearer "},{"name":"X-Old","kind":"secret"}],"projects":[{"machineId":"devbox","projectId":"p1"}],"integration":{"readTools":["search"]}"#;
    let one = server("linear", "").replace(r#","headers":[]"#, headers);
    let mut t = trial();
    show(&mut t, std::slice::from_ref(&one));
    let mut set = Set::of(&t.area.servers.team[0]);
    set.enabled = false;
    t.ask(Ask::Save(set, Then::Nothing));
    let sent = t.answer("mcp_server_set", &format!(r#"{{"server":{one}}}"#));
    assert_eq!(
        sent,
        r#"{"scope":{"kind":"global"},"name":"linear","enabled":false,"roles":{"lead":true,"writers":true,"reviewers":true},"transport":{"type":"http","url":"https://mcp.linear.example/mcp"},"env":[],"headers":[{"kind":"plain","name":"X-Team","value":"core"},{"kind":"vault","name":"Authorization","itemId":"i1","field":"token","prefix":"Bearer "},{"kind":"keep","name":"X-Old"}],"projects":[{"machineId":"devbox","projectId":"p1"}],"integration":{"readTools":["search"]}}"#
    );
    assert!(matches!(t.table.said.last(), Some(Heard::Saved(_, Ok(_)))));
}

#[test]
fn what_is_pasted_leaves_sealed_and_is_never_printed() {
    let give = Give::Paste {
        name: "Authorization".into(),
        value: Secret::new("made-up-key"),
        prefix: "Bearer ".into(),
    };
    let set = Set {
        place: Place::team("mine"),
        enabled: true,
        roles: Roles { lead: true, reviewers: true, writers: true },
        transport: Transport {
            kind: "http".into(),
            url: Some("https://mine.example".into()),
            command: None,
            args: vec![],
        },
        env: vec![],
        headers: vec![give],
        bots: None,
        integration: None,
    };
    let mut t = trial();
    assert!(!format!("{set:?}").contains("made-up"));
    t.ask(Ask::Save(set, Then::Test));
    t.answer("vault_status", &format!(r#"{{"hubBoxKey":"{HUB}"}}"#));
    let sent = t.answer("mcp_server_set", &format!(r#"{{"server":{}}}"#, server("mine", "")));
    assert!(sent.contains(r#""kind":"paste","name":"Authorization","sealed":""#), "{sent}");
    assert!(sent.contains(r#""prefix":"Bearer ""#) && !sent.contains("made-up"));
    // Tested as soon as it is saved.
    let tested = r#"{"machineId":"devbox","result":{"tools":[{"name":"a"},{"name":"b"}]}}"#;
    assert_eq!(t.answer("mcp_server_test", tested), r#"{"scope":{"kind":"global"},"name":"mine"}"#);
    let Some(Heard::Tested { out: Ok(out), .. }) = t.table.said.last() else { panic!() };
    assert_eq!((out.tools, &out.error), (Some(2), &None));
}

#[test]
fn a_sign_in_runs_from_its_page_to_the_test() {
    let mut t = trial();
    show(&mut t, &[server("notion", &oauth("needed", ""))]);
    t.ask(Ask::SignIn(Place::team("notion")));
    let sent = t.answer("mcp_oauth_start", PAGE);
    assert!(sent.contains(r#""hubUrl":"https://devbox.example""#), "{sent}");
    let to = Json::parse_str(&sent).unwrap().get("returnTo").unwrap().str().unwrap().into_owned();
    assert_eq!(signing(&t).step, Step::Waiting { host: "login.notion.example".into() });

    // The browser goes through this app's own page, and comes back with its cookie.
    let page = visit(&opened(), "");
    let went = told(&mut t, &page);
    assert_eq!(header(&went, "location"), "https://login.notion.example/authorize?state=s");
    let cookie = header(&went, "set-cookie").split(';').next().unwrap().to_owned();
    let back = visit(&format!("{to}?code=c%20d&state=s"), &cookie);
    until(&mut t, "oauth_finish");
    let sent = t.answer("oauth_finish", r#"{"title":"Signed in","text":"Close this tab."}"#);
    assert_eq!(sent, r#"{"returned":"?code=c%20d&state=s"}"#);
    assert!(told(&mut t, &back).contains("Signed in"));

    // The workspace says it holds; a read from before the sign-in says nothing of it.
    t.answer("mcp_servers_get", &servers(&[server("notion", &oauth("needed", r#","signingIn":true"#))]));
    let on = oauth("connected", r#","signedInAt":"2026-12-24T10:00:00Z""#);
    t.answer("mcp_servers_get", &servers(&[server("notion", &on)]));
    assert_eq!(signing(&t).step, Step::Testing);
    t.answer("mcp_server_test", r#"{"machineId":"devbox","result":{"tools":[]}}"#);
    assert_eq!(signing(&t).step, Step::Done);
}

#[test]
fn a_sign_in_that_fails_says_why_and_can_begin_again() {
    let mut t = trial();
    show(&mut t, &[server("notion", &oauth("needed", ""))]);
    t.ask(Ask::SignIn(Place::team("notion")));
    t.answer("mcp_oauth_start", PAGE);
    let no = oauth("needed", r#","problem":"You pressed Cancel.""#);
    t.answer("mcp_servers_get", &servers(&[server("notion", &no)]));
    let now = signing(&t);
    assert_eq!((now.step, &*now.why.unwrap().message), (Step::Ready, "You pressed Cancel."));

    // Nobody follows the next one; its answers are nobody's.
    t.ask(Ask::SignIn(Place::team("notion")));
    t.ask(Ask::StopSignIn);
    OPENED.take();
    t.answer("mcp_oauth_start", PAGE);
    assert!(OPENED.take().is_empty());
    assert_eq!(t.table.said.last(), Some(&Heard::Signing(None)));
}

#[test]
fn a_service_that_wants_https_or_an_app_of_ones_own_says_so() {
    let mut t = trial();
    show(&mut t, &[server("notion", "")]);
    t.ask(Ask::SignIn(Place::team("notion")));
    let mut needs = CallError::offline();
    (needs.code, needs.reason) = ("invalid".into(), Some("needs_https".into()));
    t.refuse("mcp_oauth_start", needs);
    assert!(signing(&t).https && signing(&t).why.is_none());

    t.ask(Ask::SignIn(Place::team("notion")));
    let own = format!(
        r#"{{"needsClient":{{"boxPubKey":"{HUB}","issuer":"https://login.notion.example/x"}},"redirectUri":"https://fleetd.dev/oauth/x"}}"#
    );
    t.answer("mcp_oauth_start", &own);
    let Step::Client { redirect, issuer, known } = signing(&t).step else { panic!() };
    assert_eq!((&*redirect, &*issuer, known), ("https://fleetd.dev/oauth/x", "login.notion.example", None));
    let secret = Secret::new("made-up");
    t.ask(Ask::Client { id: "app".into(), secret });
    // Refused: what was typed stays on show.
    let sent = t.refuse("mcp_oauth_start", CallError::offline());
    assert!(sent.contains(r#""client":{"clientId":"app","sealedSecret":""#) && !sent.contains("made-up"));
    assert!(matches!(signing(&t).step, Step::Client { .. }) && signing(&t).why.is_some());
    assert!(!format!("{:?}", t.table.said).contains("made-up"));
}

fn google(name: &str, by: &str, at: &str) -> String {
    let more = format!(r#","provider":"composio","connectedBy":"{by}""#);
    server(name, &format!("{more}{}", oauth("connected", &format!(r#","signedInAt":"{at}""#))))
}

#[test]
fn another_google_account_is_there_once_it_signed_in() {
    let url = r#"{"url":"https://accounts.google.com/x","server":"google-2"}"#;
    let one = google("google", "me", "1");
    let start = |t: &mut Trial<Area>| {
        show(t, std::slice::from_ref(&one));
        t.ask(Ask::Google { server: None, me: "me".into() });
        let sent = t.answer("google_connect", url);
        assert!(sent.contains(r#""add":true"#), "{sent}");
        t.answer("mcp_servers_get", &servers(std::slice::from_ref(&one)));
        assert!(matches!(signing(t).step, Step::Waiting { .. }));
    };
    let mut t = trial();
    start(&mut t);
    t.event(r#"{"type":"mcp.oauth","data":{}}"#);
    // Someone else's account meanwhile is not this one.
    t.answer("mcp_servers_get", &servers(&[one.clone(), google("google-3", "you", "2")]));
    assert!(matches!(signing(&t).step, Step::Waiting { .. }));
    t.event(r#"{"type":"mcp.oauth","data":{}}"#);
    t.answer("mcp_servers_get", &servers(&[one.clone(), google("google-2", "me", "2")]));
    assert_eq!(signing(&t).step, Step::Done);

    // The address was connected already: that one signed in again instead.
    let mut t = trial();
    start(&mut t);
    t.event(r#"{"type":"mcp.oauth","data":{}}"#);
    t.answer("mcp_servers_get", &servers(&[google("google", "me", "3")]));
    assert_eq!(signing(&t).step, Step::Done);
}

#[test]
fn the_composio_key_is_checked_sealed_and_then_google_can_begin() {
    let mut t = trial();
    let key = |k: &str| Ask::GoogleKey { key: Secret::new(k), config: " ac_1 ".into() };
    t.ask(key("two words"));
    assert!(signing(&t).step == Step::Key && signing(&t).why.is_some());
    t.ask(key("ak_made_up"));
    assert_eq!(signing(&t).step, Step::Saving);
    t.answer("vault_status", &format!(r#"{{"hubBoxKey":"{HUB}"}}"#));
    let sent = t.answer("google_key_set", "{}");
    assert!(sent.contains(r#""authConfigId":"ac_1""#) && !sent.contains("ak_"), "{sent}");
    assert_eq!(steps(&t), [Step::Key, Step::Saving, Step::Ready]);
}

#[test]
fn tailscale_is_read_again_while_someone_signs_in() {
    let mut t = trial();
    t.ask(Ask::Show(What::Tailnet));
    t.answer("tailnet_get", r#"{"status":"off"}"#);
    assert!(t.table.later.is_empty());
    t.ask(Ask::TailnetOn);
    t.answer("tailnet_connect", r#"{"status":"login","loginUrl":"file:///usr/bin/made-up"}"#);
    assert!(OPENED.with_borrow(Vec::is_empty), "a web address or nothing");
    t.ask(Ask::TailnetOn);
    t.answer("tailnet_connect", r#"{"status":"login","loginUrl":"https://login.tailscale.com/a/x"}"#);
    assert_eq!(opened(), "https://login.tailscale.com/a/x");
    t.answer("tailnet_get", r#"{"status":"login","loginUrl":"https://login.tailscale.com/a/x"}"#);
    assert_eq!(t.table.later.len(), 1);
    t.back();
    // Not reached: what it was stands.
    let said = t.table.said.len();
    t.refuse("tailnet_get", CallError::offline());
    assert_eq!(t.table.said.len(), said);
    t.connected(true);
    t.answer("tailnet_get", r#"{"status":"connected","device":"fleetd","tailnet":"made-up.ts.net"}"#);
    assert!(t.table.later.is_empty());
    assert!(matches!(t.table.said.last(), Some(Heard::Tailnet(Some(n))) if n.status == TailnetIs::Connected));
}

#[test]
fn a_code_hosts_key_is_sealed_and_a_disconnect_is_followed() {
    let mut t = trial();
    let app = |key: &str| HostKey {
        host: "gitcafe.com".into(),
        app: "42".into(),
        key_id: None,
        slug: Some("fleetd".into()),
        redirect: None,
        key: Secret::new(key),
    };
    t.ask(Ask::HostKey(app("not a key")));
    assert!(matches!(t.table.said.last(), Some(Heard::Did(Act::HostKey(_), Some(_)))));
    let file = "-----BEGIN PRIVATE KEY-----\nbWFkZSB1cA==\n-----END PRIVATE KEY-----";
    t.ask(Ask::HostKey(app(file)));
    t.answer("vault_status", &format!(r#"{{"hubBoxKey":"{HUB}"}}"#));
    let sent = t.answer("host_app_key_set", "{}");
    assert!(sent.starts_with(r#"{"host":"gitcafe.com","appId":"42","slug":"fleetd","sealed":""#));
    assert!(!sent.contains("bWFk"));

    t.ask(Ask::Show(What::Hosts));
    let leaving = r#"{"apps":[{"host":"gitcafe.com","state":"disconnecting","name":"fleetd","appId":"42","missing":[],"disconnect":{"machinesHolding":["devbox"],"said":"","stillInstalled":true}}]}"#;
    t.answer("host_app_get", leaving);
    assert_eq!(t.table.later.len(), 1, "until its machines let go");
    t.ask(Ask::Leave);
    t.back();
    assert!(t.table.calls.is_empty(), "off show, nothing is read");
}

#[test]
fn a_guide_for_what_was_typed_before_says_nothing() {
    let mut t = trial();
    let guide = |name: &str| HostGuide {
        host: "gitcafe.com".into(),
        name: Some(name.into()),
        organization: None,
        redirect: None,
    };
    let page = |name: &str| {
        format!(
            r#"{{"host":"gitcafe.com","page":"https://gitcafe.com/{name}","keyCommands":[],"needs":[],"scopes":[],"values":[]}}"#
        )
    };
    t.ask(Ask::HostGuide(guide("old")));
    t.ask(Ask::HostGuide(guide("older")));
    t.ask(Ask::HostGuide(guide("new")));
    let (first, second) = (t.table.calls.remove(0), t.table.calls.remove(0));
    t.answer("host_app_guide", &page("new"));
    t.table.calls = vec![first, second];
    t.answer("host_app_guide", &page("old"));
    t.refuse("host_app_guide", CallError::offline());
    let said: Vec<_> = t.table.said.iter().collect();
    assert!(
        matches!(&said[..], [Heard::Guide(Ok(g))] if g.page.ends_with("/new")),
        "{said:?}"
    );
}

const APP: &str = r#"{"name":"fleetd-team","owner":"team","clientId":"Iv1","htmlUrl":"https://github.example/apps/fleetd-team","settingsUrl":"https://github.example/settings","installations":[]}"#;

#[test]
fn github_connects_in_one_trip() {
    let mut t = trial();
    t.ask(Ask::GitHub { name: "fleetd-team".into(), organization: Some("team".into()) });
    t.answer("github_app_get", r#"{"app":null,"authorizeUrl":"https://github.example/login/oauth/authorize"}"#);
    let form = r#"{"manifest":"{\"a\":\"<b>\"}","postTo":"https://github.example/organizations/team/settings/apps/new"}"#;
    let sent = t.answer("github_app_manifest", form);
    let callback = Json::parse_str(&sent).unwrap().get("callback").unwrap().str().unwrap().into_owned();
    let home = opened();
    let page = visit(&home, "");
    let page = told(&mut t, &page);
    // The form carries the state that only this trip knows.
    let state = page.split("apps/new?state=").nth(1).unwrap().split('"').next().unwrap().to_owned();
    assert!(page.contains("&#60;b&#62;"), "{page}");
    let odd = visit(&format!("{home}created?code=c&state=other"), "");
    assert!(told(&mut t, &odd).starts_with("HTTP/1.1 400"));

    let made = visit(&format!("{home}created?code=c1&state={state}"), "");
    until(&mut t, "github_app_create");
    let sent = t.answer("github_app_create", &format!(r#"{{"app":{APP}}}"#));
    assert_eq!(sent, r#"{"code":"c1"}"#);
    let went = told(&mut t, &made);
    let to = format!("https://github.example/apps/fleetd-team/installations/new?state={state}");
    assert_eq!(header(&went, "location"), to);

    let done = visit(&format!("{callback}?code=c2&installation_id=7&state={state}"), "");
    until(&mut t, "github_connect");
    let sent = t.answer("github_connect", "{}");
    assert!(sent.starts_with(r#"{"code":"c2","redirectUri":"http://127.0.0.1:"#), "{sent}");
    assert!(told(&mut t, &done).contains("GitHub is connected"));
    t.answer("github_app_test", "{}");
    assert_eq!(t.table.said.last(), Some(&Heard::Did(Act::GitHub, None)));
}

#[test]
fn ones_own_account_signs_in_with_a_proof_and_can_be_stopped() {
    let mut t = trial();
    t.ask(Ask::Account);
    let got = format!(r#"{{"app":{APP},"authorizeUrl":"https://github.example/login/oauth/authorize"}}"#);
    t.answer("github_app_get", &got);
    let page = visit(&opened(), "");
    let went = told(&mut t, &page);
    let to = header(&went, "location").to_owned();
    assert!(to.starts_with("https://github.example/login/oauth/authorize?client_id=Iv1&"));
    assert!(to.contains("code_challenge_method=S256"));
    let state = crate::http::query(to.split_once('?').unwrap().1, "state").unwrap();
    let back = crate::http::query(to.split_once('?').unwrap().1, "redirect_uri").unwrap();
    let end = visit(&format!("{back}?code=c&state={state}"), "");
    until(&mut t, "github_connect");
    assert!(t.answer("github_connect", "{}").contains(r#""codeVerifier":""#));
    assert!(told(&mut t, &end).contains("GitHub is connected"));
    assert_eq!(t.table.said.last(), Some(&Heard::Did(Act::Account, None)));

    t.ask(Ask::Account);
    t.answer("github_app_get", &got);
    t.ask(Ask::StopGitHub);
    let Some(Heard::Did(Act::Account, Some(why))) = t.table.said.last() else { panic!() };
    assert_eq!(&*why.code, "cancelled");
}

#[test]
fn a_host_is_left_with_the_workspaces_own_words() {
    let mut t = trial();
    t.ask(Ask::HostOff("gitcafe".into()));
    let gone = r#"{"done":true,"said":"GitCafe is disconnected.","uninstallUrl":"https://host.example/i/1"}"#;
    t.answer("host_app_disconnect", gone);
    let left = Left {
        done: true,
        said: "GitCafe is disconnected.".into(),
        line: None,
        uninstall: Some("https://host.example/i/1".into()),
    };
    assert_eq!(t.table.said[..2], [
        Heard::HostLeft("gitcafe".into(), left),
        Heard::Did(Act::HostOff("gitcafe".into()), None),
    ]);
}

#[test]
fn what_a_disconnect_stops_is_known() {
    let mut t = trial();
    t.ask(Ask::Show(What::BotRepos));
    let bot = |id: &str, more: &str| {
        format!(
            r#"{{"machineId":"m","projectId":"{id}"{more},"repos":[{{"repoKey":"git.cafe/acme/shop"}},{{}}]}}"#
        )
    };
    let gone = bot("old", r#","archivedAt":"2026-12-01T00:00:00.000Z""#);
    t.answer("project_get", &format!(r#"{{"projects":[{},{gone}]}}"#, bot("shop", "")));
    let shop = BotId { machine: "m".into(), project: "shop".into() };
    let repos = vec![(shop.clone(), vec!["git.cafe/acme/shop".into()])];
    assert_eq!(t.table.said.last(), Some(&Heard::BotRepos(repos)));
    t.ask(Ask::Open(shop.clone()));
    let pull = |state: &str| format!(r#"{{"repo":"git.cafe/acme/shop","state":"{state}"}}"#);
    let all = [pull("open"), pull("merged"), pull("draft")].join(",");
    let sent = t.answer("pr_list", &format!(r#"{{"prs":[{all}]}}"#));
    assert_eq!(sent, r#"{"projectRef":{"machineId":"m","projectId":"shop"}}"#);
    let open = vec!["git.cafe/acme/shop".to_owned(); 2];
    assert_eq!(t.table.said.last(), Some(&Heard::Open(shop, open)));
}
