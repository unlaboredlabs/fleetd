//! The way back of a sign-in to a service: the browser ends at an address of this app's own, and only the browser that
//! this app opened can finish it. It opens the sign-in through a page here, good once, which marks it with a cookie and
//! goes on to the service; what comes back without that mark finishes nothing.

use std::time::{Duration, Instant};

use super::port::{Knock, NOT_HERE, Port};
use crate::cloud;

/// The workspace's 15 minutes for a sign-in, and the trip back.
pub const WAIT: Duration = Duration::from_secs(16 * 60);

#[derive(Default)]
pub struct Returns {
    port: Option<Port>,
    waiting: Vec<Return>,
}

struct Return {
    /// Where the browser ends.
    path: String,
    /// What its cookie says.
    mark: String,
    until: Instant,
    /// Where the browser may begin, each good once, and the service's page it goes on to.
    starts: Vec<(String, String)>,
}

impl Returns {
    /// An address for one sign-in to end on; `None` when this computer lets nothing listen.
    pub fn open(&mut self) -> Option<String> {
        self.tidy();
        let (path, mark) = (cloud::random::<16>()?, cloud::random::<16>()?);
        if self.port.is_none() {
            self.port = Port::open();
        }
        let base = self.port.as_ref()?.base();
        let path = format!("/r/{path}");
        let to = format!("{base}{path}");
        self.waiting.push(Return {
            path,
            mark,
            until: Instant::now() + WAIT,
            starts: Vec::new(),
        });
        Some(to)
    }

    /// What the browser opens for the sign-in that ends on `to`, whose service's page is `url`. `None` once it is over.
    pub fn start(&mut self, to: &str, url: &str) -> Option<String> {
        let base = self.port.as_ref()?.base();
        let path = to.strip_prefix(&base)?;
        let at = self.waiting.iter_mut().find(|w| w.path == path)?;
        let start = format!("/s/{}", cloud::random::<16>()?);
        let open = format!("{base}{start}");
        at.starts.push((start, url.into()));
        Some(open)
    }

    /// The port while a sign-in waits on it.
    pub fn port(&mut self) -> Option<&Port> {
        self.tidy();
        self.port.as_ref()
    }

    /// Answers a browser, unless it brings a sign-in's answer: that one is the caller's to finish and to answer.
    pub fn knock(&mut self, knock: Knock) -> Option<Knock> {
        self.tidy();
        for w in &mut self.waiting {
            if let Some(i) = w.starts.iter().position(|s| s.0 == knock.path) {
                let (_, url) = w.starts.remove(i);
                let cookie = format!(
                    "fleetd_sign_in={}; Path={}; Max-Age={}; HttpOnly; SameSite=Lax",
                    w.mark,
                    w.path,
                    WAIT.as_secs()
                );
                knock.go(&url, Some(&cookie));
                return None;
            }
        }
        let at = self.waiting.iter().position(|w| w.path == knock.path);
        let Some(at) = at.filter(|_| crate::http::query(&knock.query, "state").is_some()) else {
            knock.say(NOT_HERE);
            return None;
        };
        let mark = format!("fleetd_sign_in={}", self.waiting[at].mark);
        if !knock.cookies.split(';').any(|c| c.trim() == mark) {
            knock.say((
                "403 Forbidden",
                "Not signed in",
                "This sign-in was started in another browser. Start it again from fleetd.",
            ));
            return None;
        }
        self.waiting.remove(at);
        self.tidy();
        Some(knock)
    }

    /// The port closes with the last sign-in that waits.
    fn tidy(&mut self) {
        let now = Instant::now();
        self.waiting.retain(|w| w.until > now);
        if self.waiting.is_empty() {
            self.port = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpStream;

    /// A browser: asks for `url` with this cookie, and gives the whole answer.
    fn visit(returns: &mut Returns, url: &str, cookie: &str) -> (String, Option<Knock>) {
        let rest = url.strip_prefix("http://").unwrap();
        let (host, path) = rest.split_at(rest.find('/').unwrap());
        let mut to = TcpStream::connect(host).unwrap();
        write!(to, "GET {path} HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n").unwrap();
        let next = returns.port().unwrap().next(Duration::from_secs(5));
        let left = returns.knock(next().expect("a knock"));
        let mut said = String::new();
        if left.is_none() {
            let _ = to.read_to_string(&mut said);
        }
        (said, left)
    }

    #[test]
    fn only_the_browser_opened_here_finishes_a_sign_in() {
        let mut r = Returns::default();
        let to = r.open().unwrap();
        let start = r.start(&to, "https://notion.example/authorize?a=1").unwrap();
        let back = format!("{to}?code=c&state=s");
        // Another browser with the address gets nowhere, and the sign-in still waits.
        assert!(visit(&mut r, &back, "other=1").0.starts_with("HTTP/1.1 403"));
        let (went, _) = visit(&mut r, &start, "");
        assert!(went.contains("location: https://notion.example/authorize?a=1\r\n"), "{went}");
        let cookie = went.split("set-cookie: ").nth(1).unwrap();
        let cookie = cookie.split(';').next().unwrap().to_owned();
        // The first page is good once.
        assert!(visit(&mut r, &start, "").0.starts_with("HTTP/1.1 404"));
        // Without an answer's state it is no answer.
        assert!(visit(&mut r, &to, &cookie).0.starts_with("HTTP/1.1 404"));
        let (_, left) = visit(&mut r, &back, &format!("a=b; {cookie}"));
        assert_eq!(left.expect("the answer").query, "code=c&state=s");
        // Over: the port is closed with it.
        assert!(r.port().is_none() && r.start(&to, "https://x.example").is_none());
    }

    #[test]
    fn two_apps_have_an_address_each() {
        let (mut one, mut two) = (Returns::default(), Returns::default());
        let (a, b) = (one.open().unwrap(), two.open().unwrap());
        let port = |u: &str| u.split('/').nth(2).unwrap().to_owned();
        assert_ne!(port(&a), port(&b));
        // What came for one app is nothing to the other.
        let start = one.start(&a, "https://x.example").unwrap();
        let astray = start.replace(&port(&a), &port(&b));
        assert!(visit(&mut two, &astray, "").0.starts_with("HTTP/1.1 404"));
        assert!(visit(&mut one, &start, "").0.starts_with("HTTP/1.1 302"));
    }

    #[test]
    fn a_page_under_another_name_is_not_let_in() {
        let mut r = Returns::default();
        let to = r.open().unwrap();
        let host = to.split('/').nth(2).unwrap();
        let mut at = TcpStream::connect(host).unwrap();
        write!(at, "GET / HTTP/1.1\r\nHost: evil.example\r\n\r\n").unwrap();
        let mut said = String::new();
        let _ = at.read_to_string(&mut said);
        assert!(said.starts_with("HTTP/1.1 404"), "{said}");
    }
}
