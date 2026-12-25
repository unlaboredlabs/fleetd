//! An address of this computer's own for a browser to come back to. Each has a port nobody else holds, so what a
//! browser brings goes to the app that sent it there, also when two of them run.

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::time::Duration;

use crate::cloud;

/// Requests read at a time: a browser opens a few, and a program that keeps knocking gets no more.
const AT_ONCE: usize = 16;

/// Open until it is dropped.
pub struct Port {
    port: u16,
    door: Arc<Door>,
}

#[derive(Default)]
struct Door {
    knocks: Mutex<VecDeque<Knock>>,
    came: Condvar,
    over: AtomicBool,
    reading: AtomicUsize,
}

/// A browser at the door. It waits until it is answered.
pub struct Knock {
    pub path: String,
    /// Without its `?`.
    pub query: String,
    pub cookies: String,
    page: TcpStream,
}

pub const NOT_HERE: (&str, &str, &str) = (
    "404 Not Found",
    "Nothing here",
    "This address is fleetd's, for a sign-in it started. Go back to fleetd and sign in again.",
);

impl Port {
    /// `None` when this computer lets nothing listen on 127.0.0.1.
    pub fn open() -> Option<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).ok()?;
        let port = listener.local_addr().ok()?.port();
        let door = Arc::<Door>::default();
        let at = door.clone();
        std::thread::Builder::new()
            .name("way back".into())
            .spawn(move || at.listen(&listener, port))
            .ok()?;
        Some(Port { port, door })
    }

    pub fn base(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// What waits for the next knock, `within` at most; `None` then, or once the port is closed.
    pub fn next(&self, within: Duration) -> impl FnOnce() -> Option<Knock> + Send + use<> {
        let door = self.door.clone();
        move || {
            let knocks = door.knocks.lock().unwrap_or_else(PoisonError::into_inner);
            let shut = |k: &mut VecDeque<Knock>| k.is_empty() && !door.over.load(Ordering::SeqCst);
            let waited = door.came.wait_timeout_while(knocks, within, shut);
            waited.unwrap_or_else(PoisonError::into_inner).0.pop_front()
        }
    }
}

impl Drop for Port {
    fn drop(&mut self) {
        self.door.over.store(true, Ordering::SeqCst);
        self.door.came.notify_all();
        // Its own knock ends the wait for the next one.
        let _ = TcpStream::connect((Ipv4Addr::LOCALHOST, self.port));
    }
}

impl Door {
    fn listen(self: Arc<Self>, listener: &TcpListener, port: u16) {
        // A page of another site whose name points at 127.0.0.1 comes under that name: only these two are answered.
        let hosts = [format!("127.0.0.1:{port}"), format!("localhost:{port}")];
        loop {
            let from = listener.accept();
            if self.over.load(Ordering::SeqCst) {
                return;
            }
            // Out of files, say: not a reason to spin.
            let Ok((from, _)) = from else {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            };
            if self.reading.fetch_add(1, Ordering::SeqCst) >= AT_ONCE {
                self.reading.fetch_sub(1, Ordering::SeqCst);
                continue;
            }
            let (door, hosts) = (self.clone(), hosts.clone());
            let read = std::thread::Builder::new()
                .name("way back".into())
                .spawn(move || {
                    let knock = read(from, &hosts);
                    door.reading.fetch_sub(1, Ordering::SeqCst);
                    if let Some(knock) = knock {
                        let mut knocks = door.knocks.lock().unwrap_or_else(PoisonError::into_inner);
                        knocks.push_back(knock);
                        door.came.notify_one();
                    }
                });
            if read.is_err() {
                self.reading.fetch_sub(1, Ordering::SeqCst);
            }
        }
    }
}

fn read(mut from: TcpStream, hosts: &[String]) -> Option<Knock> {
    let _ = from.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = from.set_write_timeout(Some(Duration::from_secs(5)));
    let mut head = Vec::new();
    let mut piece = [0; 2048];
    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
        match from.read(&mut piece) {
            Ok(n) if n > 0 && head.len() < 16 * 1024 => head.extend(&piece[..n]),
            _ => return None,
        }
    }
    let head = String::from_utf8_lossy(&head);
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or_default().split(' ');
    let (method, at) = (first.next(), first.next().unwrap_or_default());
    let fields: Vec<_> = lines
        .take_while(|l| !l.is_empty())
        .filter_map(|l| l.split_once(':'))
        .collect();
    let field = |name: &str| {
        let is = fields.iter().find(|(n, _)| n.eq_ignore_ascii_case(name));
        is.map_or("", |(_, v)| v.trim())
    };
    let (path, query) = at.split_once('?').unwrap_or((at, ""));
    let knock = Knock {
        path: path.into(),
        query: query.into(),
        cookies: field("cookie").into(),
        page: from,
    };
    if method == Some("GET") && hosts.iter().any(|h| h == field("host")) {
        return Some(knock);
    }
    knock.say(NOT_HERE);
    None
}

impl Knock {
    /// fleetd's own page: its status, a title and a line.
    pub fn say(mut self, (status, title, line): (&str, &str, &str)) {
        let (status, title, line) = (status.to_owned(), title.to_owned(), line.to_owned());
        behind(move || cloud::page(&mut self.page, &status, (&title, &line)));
    }

    /// Sends the browser on; `cookie` as `set-cookie` has it.
    pub fn go(self, url: &str, cookie: Option<&str>) {
        // A line break would write headers of its own.
        if url.chars().any(char::is_control) {
            return self.say(NOT_HERE);
        }
        let cookie = cookie.map_or(String::new(), |c| format!("set-cookie: {c}\r\n"));
        self.send(format!(
            "HTTP/1.1 302 Found\r\nlocation: {url}\r\n{cookie}cache-control: no-store\r\nreferrer-policy: no-referrer\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
        ));
    }

    /// A page of the caller's own.
    pub fn show(self, html: &str) {
        self.send(format!(
            "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\ncache-control: no-store\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{html}",
            html.len()
        ));
    }

    fn send(mut self, answer: String) {
        behind(move || {
            let _ = self.page.write_all(answer.as_bytes());
            let _ = self.page.shutdown(std::net::Shutdown::Write);
            // Closed with bytes unread, the browser may see a reset in place of the page.
            let _ = self.page.set_read_timeout(Some(Duration::from_millis(200)));
            let _ = self.page.read(&mut [0; 1024]);
        });
    }
}

/// Off the link's thread: a browser may be slow to take its page.
fn behind(run: impl FnOnce() + Send + 'static) {
    let _ = std::thread::Builder::new().name("way back".into()).spawn(run);
}
