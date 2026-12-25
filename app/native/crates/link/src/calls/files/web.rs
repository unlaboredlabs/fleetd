//! A report that is a web page, shown in this computer's browser and held apart there, as today's app holds it in a
//! frame of its own (app/desktop: src/shared/artifactPage.ts, src/main/artifactFrames.ts).
//!
//! A port of this computer answers with two pages. The outer one is fleetd's: a sandboxed frame, and the one script
//! that opens a link the person clicked. The inner one is the report, behind the same CSP and the same first script
//! as today. It needs the outer one: a sandboxed page that stood alone could still leave for another address and take
//! what it says along, while in the frame `frame-src` keeps it here.
//!
//! A file for the browser would need no port, but one from a snap, Ubuntu's own Firefox say, may not read it.
//!
//! A Mac shows the same two pages in the window itself (`Framed`), at an address only the app answers, as today's.

use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::time::Duration;

use super::Artifact;
use crate::cloud::{html, landing, random};

/// The pages that still answer: the newest few.
const KEPT: usize = 8;
/// Answered at once; a program that opens more waits for none.
const CONNECTIONS: usize = 32;

/// What a report may do: run its own scripts and styles; load nothing.
pub(super) const CSP: &str = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; \
    img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; \
    worker-src 'none'; form-action 'none'; base-uri 'none'; require-trusted-types-for 'script'; \
    trusted-types default; sandbox allow-scripts";
const FENCE: &str = include_str!("fence.js");
const SHELL: &str = include_str!("shell.html");

struct Page {
    /// In the address the browser is started with, which other people on this computer can read in the list of
    /// programs: the first to come gets the page, and after that only the same browser, by its cookie.
    token: String,
    cookie: String,
    taken: bool,
    /// The report's own address, which only the outer page says.
    inner: String,
    /// Carried by its link messages.
    key: String,
    title: String,
    html: Arc<str>,
}

struct Door {
    /// `127.0.0.1:<port>`: a request for any other host was sent here by a page playing a name of its own.
    host: String,
    at: SocketAddr,
    pages: Mutex<Vec<Page>>,
    over: AtomicBool,
    open: AtomicUsize,
}

/// The pages in the browser. They answer until it is dropped, so a reload works while the app runs.
#[derive(Default)]
pub(super) struct Pages(Option<Arc<Door>>);

impl Pages {
    /// Keeps a report and gives the address that shows it.
    pub fn put(&mut self, title: &str, words: &str) -> Result<String, &'static str> {
        let door = match &self.0 {
            Some(door) => door.clone(),
            None => {
                let door = Door::open().map_err(|_| "This app couldn’t listen on this computer for your browser.")?;
                self.0.insert(door).clone()
            }
        };
        let secret = || random::<16>().ok_or("This computer gave no random numbers to do it safely.");
        let (token, cookie, inner, key) = (secret()?, secret()?, secret()?, secret()?);
        let at = format!("http://{}/{token}/", door.host);
        let page = Page {
            token,
            cookie,
            taken: false,
            inner,
            key,
            title: title.into(),
            html: words.into(),
        };
        let mut pages = door.pages();
        pages.push(page);
        if pages.len() > KEPT {
            pages.remove(0);
        }
        Ok(at)
    }
}

impl Drop for Pages {
    fn drop(&mut self) {
        if let Some(door) = &self.0 {
            door.over.store(true, Ordering::SeqCst);
            // It waits for the next to come.
            let _ = TcpStream::connect_timeout(&door.at, Duration::from_millis(200));
        }
    }
}

struct Answer {
    status: &'static str,
    more: String,
    body: String,
}

impl Door {
    fn open() -> std::io::Result<Arc<Door>> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let at = listener.local_addr()?;
        let door = Arc::new(Door {
            host: at.to_string(),
            at,
            pages: Mutex::default(),
            over: AtomicBool::new(false),
            open: AtomicUsize::new(0),
        });
        let mine = door.clone();
        std::thread::Builder::new().name("reports".into()).spawn(move || mine.run(&listener))?;
        Ok(door)
    }

    fn pages(&self) -> std::sync::MutexGuard<'_, Vec<Page>> {
        self.pages.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn run(self: Arc<Self>, listener: &TcpListener) {
        loop {
            let came = listener.accept();
            if self.over.load(Ordering::SeqCst) {
                return;
            }
            let Ok((stream, _)) = came else {
                // Out of files, say: not a reason to spin.
                std::thread::sleep(Duration::from_millis(100));
                continue;
            };
            if self.open.fetch_add(1, Ordering::SeqCst) >= CONNECTIONS {
                self.open.fetch_sub(1, Ordering::SeqCst);
                continue;
            }
            let door = self.clone();
            let serve = move || {
                door.serve(stream);
                door.open.fetch_sub(1, Ordering::SeqCst);
            };
            if std::thread::Builder::new().name("report".into()).spawn(serve).is_err() {
                self.open.fetch_sub(1, Ordering::SeqCst);
            }
        }
    }

    fn serve(&self, mut from: TcpStream) {
        let _ = from.set_read_timeout(Some(Duration::from_secs(10)));
        let _ = from.set_write_timeout(Some(Duration::from_secs(10)));
        let mut head = Vec::new();
        let mut piece = [0; 2048];
        while !head.windows(4).any(|w| w == b"\r\n\r\n") {
            match from.read(&mut piece) {
                Ok(n) if n > 0 && head.len() < 16 * 1024 => head.extend(&piece[..n]),
                _ => return,
            }
        }
        let Answer { status, more, body } = self.answer(&String::from_utf8_lossy(&head));
        let head = format!(
            "HTTP/1.1 {status}\r\ncontent-type: text/html; charset=utf-8\r\n{more}x-content-type-options: nosniff\r\n\
             cache-control: no-store\r\nreferrer-policy: no-referrer\r\nx-dns-prefetch-control: off\r\n\
             content-length: {}\r\nconnection: close\r\n\r\n",
            body.len()
        );
        let _ = from.write_all(head.as_bytes()).and_then(|()| from.write_all(body.as_bytes()));
    }

    fn answer(&self, head: &str) -> Answer {
        let gone = |status| Answer {
            status,
            more: "content-security-policy: default-src 'none'; style-src 'unsafe-inline'\r\n".into(),
            body: landing(("This report isn’t here any more", "Open it again from fleetd.")),
        };
        let mut lines = head.split("\r\n");
        let mut first = lines.next().unwrap_or_default().split(' ');
        let (method, at) = (first.next(), first.next().unwrap_or_default());
        let fields: Vec<_> = lines.filter_map(|l| l.split_once(':')).collect();
        let field = |name: &str| {
            let mut all = fields.iter().filter(|(n, _)| n.eq_ignore_ascii_case(name));
            all.next().map(|(_, v)| v.trim())
        };
        if method != Some("GET") || field("host") != Some(&*self.host) {
            return gone("400 Bad Request");
        }
        let mut pages = self.pages();
        let named = at.strip_prefix('/').and_then(|p| p.split_once('/'));
        let Some((page, rest)) = named.and_then(|(token, rest)| {
            let page = pages.iter_mut().find(|p| p.token == token)?;
            Some((page, rest))
        }) else {
            return gone("404 Not Found");
        };
        if rest.is_empty() {
            let has = |all: &str| all.split(';').any(|c| c.trim().strip_prefix("report=") == Some(&*page.cookie));
            if std::mem::replace(&mut page.taken, true) && !field("cookie").is_some_and(has) {
                return gone("404 Not Found");
            }
            let (csp, body) = outer(&page.title, &page.inner, &page.key, "'self'");
            let cookie = format!("report={}; Path=/{}/; HttpOnly; SameSite=Strict", page.cookie, page.token);
            return Answer {
                status: "200 OK",
                more: format!("content-security-policy: {csp}\r\nset-cookie: {cookie}\r\n"),
                body,
            };
        }
        // Only ever in the frame: by itself it could leave for another address.
        if rest != page.inner || field("sec-fetch-dest").is_some_and(|d| d != "iframe") {
            return gone("404 Not Found");
        }
        Answer {
            status: "200 OK",
            more: format!("content-security-policy: {CSP}; frame-ancestors 'self'\r\n"),
            body: fenced(&page.html, &page.key),
        }
    }
}

/// fleetd's page around the report at `inner` of `own`, with its policy.
fn outer(title: &str, inner: &str, key: &str, own: &str) -> (String, String) {
    // The page's own secrets do for its nonce: whoever reads it has them all.
    let csp = format!(
        "default-src 'none'; script-src 'nonce-{inner}'; style-src 'nonce-{inner}'; img-src data:; \
         frame-src {own}; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"
    );
    // The title last: it is the only one that could name another.
    let body = SHELL.replace("{nonce}", inner).replace("{page}", inner).replace("{key}", key);
    (csp, body.replace("{title}", &html(title)))
}

/// A report for a web view in the window: what its two addresses say, which nothing else answers.
pub struct Framed {
    token: String,
    inner: String,
    key: String,
    /// Whoever shows the report holds it; once it is closed there is nothing left to answer with.
    of: Weak<Artifact>,
}

impl Framed {
    pub const SCHEME: &str = "fleetd-report";

    /// None without random numbers: the browser shows it then, or says so too.
    pub fn new(of: &Arc<Artifact>) -> Option<Framed> {
        Some(Framed {
            token: random::<16>()?,
            inner: random::<16>()?,
            key: random::<16>()?,
            of: Arc::downgrade(of),
        })
    }

    /// Of the outer page, the one the web view opens.
    pub fn address(&self) -> String {
        format!("{}://{}/", Self::SCHEME, self.token)
    }

    /// Whether a frame may go there: the window's own to the outer page, the one inside it to the report.
    pub fn allows(&self, to: &str, main: bool) -> bool {
        let to = to.split('#').next().unwrap_or_default();
        to.strip_prefix(&self.address()).is_some_and(|rest| rest == if main { "" } else { &self.inner })
    }

    /// The policy and the page of an address.
    pub fn answer(&self, at: &str) -> Option<(String, String)> {
        let of = self.of.upgrade()?;
        let own = format!("{}:", Self::SCHEME);
        if self.allows(at, true) {
            return Some(outer(&of.this.title, &self.inner, &self.key, &own));
        }
        self.allows(at, false)
            .then(|| (format!("{CSP}; frame-ancestors {own}"), fenced(&of.content, &self.key)))
    }
}

/// The report as its frame gets it: the fence ahead of everything it says, after its doctype so it keeps its mode, and
/// its own frame tags made inert.
fn fenced(source: &str, key: &str) -> String {
    let start = source.len() - source.trim_start().len();
    let doctype = source.as_bytes()[start..]
        .get(..9)
        .filter(|w| w.eq_ignore_ascii_case(b"<!doctype"))
        .and_then(|_| source[start..].find('>'))
        .map_or(0, |end| start + end + 1);
    let mut out = String::with_capacity(source.len() + FENCE.len() + 64);
    out.push_str(&source[..doctype]);
    out.push_str("<script>");
    out.push_str(&FENCE.replace("{key}", key));
    out.push_str("</script>");
    let mut rest = &source[doctype..];
    while let Some(at) = rest.find('<') {
        let tag = &rest.as_bytes()[at + 1..];
        let long = tag.iter().take_while(|b| b.is_ascii_alphabetic()).count();
        let ends = tag.get(long).is_some_and(|b| b"\t\n\x0c\r />".contains(b));
        let frame = [&b"iframe"[..], b"frameset", b"frame", b"object", b"embed"];
        out.push_str(&rest[..=at]);
        if ends && frame.iter().any(|f| f.eq_ignore_ascii_case(&tag[..long])) {
            out.push_str("fleetd-removed-");
        }
        rest = &rest[at + 1..];
    }
    out.push_str(rest);
    out
}
