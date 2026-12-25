//! As much HTTP/1.1 as fleetd's services need: one request, one JSON answer, no redirect ever followed, as those
//! requests carry a code or a key, which must not go anywhere but the address it was meant for. And [`fetch`], for the
//! app's own updates: it carries nothing, so it may follow.
use std::fmt::Write as _;
use std::io::Write;
use std::time::{Duration, Instant};

pub use crate::net::NetError as Error;

use crate::address::{self, Origin};
use crate::net::{self, NetError, Stop, Stream, Wait};
use crate::seal::Secret;

/// An answer over this isn't one of ours.
const BODY_MOST: usize = 1024 * 1024;
const HEAD_MOST: usize = 32 * 1024;

pub struct Head {
    pub status: u16,
    /// Names in lower case.
    pub fields: Vec<(String, String)>,
}

impl Head {
    pub fn get(&self, name: &str) -> Option<&str> {
        self.fields
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, v)| v.as_str())
    }

    fn chunked(&self) -> bool {
        self.get("transfer-encoding")
            .is_some_and(|t| t.eq_ignore_ascii_case("chunked"))
    }
}

/// The answer's head, once all of it is in `buf`, and where its body begins.
fn head(buf: &[u8]) -> Result<Option<(Head, usize)>, NetError> {
    if !buf.starts_with(&b"HTTP/1."[..buf.len().min(7)]) {
        return Err(NetError::NotHttp);
    }
    let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") else {
        return if buf.len() > HEAD_MOST {
            Err(NetError::NotHttp)
        } else {
            Ok(None)
        };
    };
    let text = std::str::from_utf8(&buf[..end]).map_err(|_| NetError::NotHttp)?;
    let mut lines = text.split("\r\n");
    let status = lines
        .next()
        .and_then(|l| l.split(' ').nth(1))
        .and_then(|s| s.parse().ok())
        .ok_or(NetError::NotHttp)?;
    let fields = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(n, v)| (n.trim().to_ascii_lowercase(), v.trim().to_owned()))
        .collect();
    Ok(Some((Head { status, fields }, end + 4)))
}

/// Sends `request` and reads the answer's head; what came after it is left in the buffer. `None`: `stop` said so, asked
/// when the waker calls, and `every` so often.
pub fn ask(
    stream: &mut Stream,
    request: &[u8],
    wait: &Wait,
    until: Instant,
    every: Option<Duration>,
    stop: Stop<'_>,
) -> Result<Option<(Head, Vec<u8>)>, NetError> {
    let (mut sent, mut buf) = (0, Vec::new());
    loop {
        sent += stream.write(&request[sent..])?;
        let open = stream.read(&mut buf)?;
        if !buf.is_empty()
            && let Some((head, at)) = head(&buf)?
        {
            buf.drain(..at);
            return Ok(Some((head, buf)));
        }
        if !open {
            return Err(NetError::Reset);
        }
        let write = sent < request.len() || stream.wants_write();
        let next = every.map_or(until, |e| until.min(Instant::now() + e));
        let woken = wait.on(Some((stream.fd(), write)), Some(next), || false);
        if (woken.waker || every.is_some()) && stop() {
            return Ok(None);
        }
        if Instant::now() >= until {
            return Err(NetError::TimedOut);
        }
    }
}

/// One request with a JSON body (or a GET with none) to `origin`: the status and the body. A redirect is its status,
/// never followed.
pub fn json(
    origin: &Origin,
    path: &str,
    body: Option<&str>,
    within: Duration,
) -> Result<(u16, Vec<u8>), NetError> {
    signed(origin, None, path, body, within)
}

/// The same with a workspace's key; only `cloud::team` asks so.
pub(crate) fn signed(
    origin: &Origin,
    key: Option<&Secret>,
    path: &str,
    body: Option<&str>,
    within: Duration,
) -> Result<(u16, Vec<u8>), NetError> {
    let wait = Wait::new()?;
    let until = Instant::now() + within;
    let never: Stop<'_> = &mut || false;
    let Some(mut stream) = net::dial(origin, &wait, until, never)? else {
        return Err(NetError::TimedOut);
    };
    let mut request = format!(
        "{} {path} HTTP/1.1\r\nhost: {}\r\naccept: application/json\r\nconnection: close\r\n",
        if body.is_some() { "POST" } else { "GET" },
        origin.authority()
    );
    if let Some(key) = key {
        let _ = write!(request, "authorization: Bearer {}\r\n", key.words());
    }
    if let Some(body) = body {
        // An empty one is no JSON: a server that reads what it is told would refuse it.
        if !body.is_empty() {
            request.push_str("content-type: application/json\r\n");
        }
        let _ = write!(request, "content-length: {}\r\n", body.len());
    }
    request.push_str("\r\n");
    request.push_str(body.unwrap_or(""));
    let Some((head, buf)) = ask(&mut stream, request.as_bytes(), &wait, until, None, never)? else {
        return Err(NetError::TimedOut);
    };
    let length = head
        .get("content-length")
        .and_then(|l| l.parse::<usize>().ok());
    let body = whole(head.chunked(), length, buf, |buf| {
        if !stream.read(buf)? {
            return Ok(false);
        }
        wait.on(
            Some((stream.fd(), stream.wants_write())),
            Some(until),
            || false,
        );
        if Instant::now() >= until {
            return Err(NetError::TimedOut);
        }
        Ok(true)
    })?;
    stream.close();
    Ok((head.status, body))
}

/// The answer's body, its start in `buf`; `more` adds what came next, and says whether the connection is still open.
fn whole(
    chunked: bool,
    length: Option<usize>,
    mut buf: Vec<u8>,
    mut more: impl FnMut(&mut Vec<u8>) -> Result<bool, NetError>,
) -> Result<Vec<u8>, NetError> {
    let mut open = true;
    loop {
        if buf.len() > BODY_MOST || length.is_some_and(|l| l > BODY_MOST) {
            return Err(NetError::Other("the answer is too big".into()));
        }
        let whole = if chunked {
            dechunk(&buf)?
        } else {
            length
                .filter(|l| buf.len() >= *l)
                .map(|l| buf[..l].to_vec())
        };
        if let Some(body) = whole {
            return Ok(body);
        }
        if !open {
            // No length said: the answer ends with the connection.
            return if !chunked && length.is_none() {
                Ok(buf)
            } else {
                Err(NetError::Reset)
            };
        }
        open = more(&mut buf)?;
    }
}

/// A chunked body, once its last chunk is in.
fn dechunk(mut b: &[u8]) -> Result<Option<Vec<u8>>, NetError> {
    let mut out = Vec::new();
    loop {
        let Some(end) = b.windows(2).position(|w| w == b"\r\n") else {
            return Ok(None);
        };
        let size = std::str::from_utf8(&b[..end])
            .ok()
            .and_then(|l| usize::from_str_radix(l.split(';').next()?.trim(), 16).ok())
            .filter(|n| *n <= BODY_MOST);
        let size = size.ok_or(NetError::NotHttp)?;
        if size == 0 {
            return Ok(Some(out));
        }
        let Some(chunk) = b.get(end + 2..end + 2 + size) else {
            return Ok(None);
        };
        out.extend_from_slice(chunk);
        match b.get(end + 4 + size..) {
            Some(rest) => b = rest,
            None => return Ok(None),
        }
    }
}

/// What [`fetch`] got.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Fetched {
    /// 200: the whole file, also when only the rest was asked for. 206: the rest. Anything else: nothing was written.
    pub status: u16,
    /// The whole file's size, when the server says.
    pub total: Option<u64>,
    pub written: u64,
}

const HOPS: usize = 5;
/// A download may take as long as it takes, but not stand still for this long.
const STILL: Duration = Duration::from_secs(30);
const STOP_EVERY: Duration = Duration::from_millis(500);

/// A file from `from` on, into `to`, never a byte past `limit` in all. Only over https, or http on this computer, and
/// so is every address it is sent on to. `stop` is asked twice a second once there is a connection.
pub fn fetch(
    url: &str,
    from: u64,
    limit: u64,
    to: &mut dyn Write,
    stop: &dyn Fn() -> bool,
) -> Result<Fetched, Error> {
    let refused = || Error::Other("not an https address".into());
    let mut at = address::file(url).ok_or_else(refused)?;
    for _ in 0..=HOPS {
        match hop(&at, from, limit, to, stop)? {
            Hop::Got(got) => return Ok(got),
            // Never from https down to http, not even on this computer.
            Hop::To(next) if next.starts_with('/') && !next.starts_with("//") => {
                at = address::file(&format!("{}{next}", at.0)).ok_or_else(refused)?;
            }
            Hop::To(next) => {
                let next = address::file(&next).filter(|n| n.0.tls || !at.0.tls);
                at = next.ok_or_else(refused)?;
            }
        }
    }
    Err(Error::Other("sent on too many times".into()))
}

enum Hop {
    Got(Fetched),
    To(String),
}

fn hop(
    (origin, path): &(Origin, String),
    from: u64,
    limit: u64,
    to: &mut dyn Write,
    stop: &dyn Fn() -> bool,
) -> Result<Hop, Error> {
    let stopped = || Error::Other("stopped".into());
    let too_big = || Error::Other("the file is too big".into());
    let wait = Wait::new()?;
    let until = Instant::now() + STILL;
    let mut asked = || stop();
    let dialed = net::dial(origin, &wait, until, &mut asked)?;
    let mut stream = dialed.ok_or_else(stopped)?;
    let mut request = format!(
        "GET {path} HTTP/1.1\r\nhost: {}\r\naccept: */*\r\nuser-agent: fleetd-native\r\nconnection: close\r\n",
        origin.authority()
    );
    if from > 0 {
        let _ = write!(request, "range: bytes={from}-\r\n");
    }
    request.push_str("\r\n");
    let answer = ask(
        &mut stream,
        request.as_bytes(),
        &wait,
        until,
        Some(STOP_EVERY),
        &mut asked,
    )?;
    let (head, mut buf) = answer.ok_or_else(stopped)?;
    if matches!(head.status, 301 | 302 | 303 | 307 | 308) {
        let next = head.get("location").ok_or(Error::NotHttp)?;
        return Ok(Hop::To(next.into()));
    }
    let length = match head.get("content-length") {
        Some(l) => Some(l.parse::<u64>().map_err(|_| Error::NotHttp)?),
        None => None,
    };
    let (start, total) = match head.status {
        200 => (0, length),
        206 => {
            let (start, total) = head
                .get("content-range")
                .and_then(ranged)
                .ok_or(Error::NotHttp)?;
            if start != from {
                return Err(Error::Other("another part than the one asked for".into()));
            }
            (start, total)
        }
        status => {
            return Ok(Hop::Got(Fetched {
                status,
                total: None,
                written: 0,
            }));
        }
    };
    let room = limit.saturating_sub(start);
    if total.is_some_and(|t| t > limit) || length.is_some_and(|l| l > room) {
        return Err(too_big());
    }
    let mut body = match (head.chunked(), length) {
        (true, _) => Body::Size,
        (false, Some(l)) => Body::Left(l),
        (false, None) => Body::Open,
    };
    let (mut written, mut heard) = (0, Instant::now());
    loop {
        let mut rest = &buf[..];
        while let Some(piece) = body.next(&mut rest)? {
            written += piece.len() as u64;
            if written > room {
                return Err(too_big());
            }
            to.write_all(piece)
                .map_err(|e| Error::Other(e.to_string()))?;
        }
        let kept = rest.len();
        buf.drain(..buf.len() - kept);
        let got = Fetched {
            status: head.status,
            total,
            written,
        };
        if matches!(body, Body::Left(0) | Body::Done) {
            stream.close();
            return Ok(Hop::Got(got));
        }
        if !stream.read(&mut buf)? {
            // With no length said, the file ends with the connection; what it holds is for a signature to say.
            return if matches!(body, Body::Open) && buf.len() == kept {
                Ok(Hop::Got(got))
            } else if buf.len() > kept {
                continue;
            } else {
                Err(Error::Reset)
            };
        }
        if buf.len() > kept {
            heard = Instant::now();
            continue;
        }
        if stop() {
            return Err(stopped());
        }
        if heard.elapsed() >= STILL {
            return Err(Error::TimedOut);
        }
        wait.on(
            Some((stream.fd(), stream.wants_write())),
            Some(Instant::now() + STOP_EVERY),
            || false,
        );
    }
}

/// Where a part begins, and the whole's size: `bytes 5-9/10`.
fn ranged(field: &str) -> Option<(u64, Option<u64>)> {
    let (part, total) = field.strip_prefix("bytes ")?.split_once('/')?;
    let start = part.split_once('-')?.0.parse().ok()?;
    match total {
        "*" => Some((start, None)),
        total => Some((start, Some(total.parse().ok()?))),
    }
}

/// How far a body is, with nothing of it kept.
enum Body {
    Left(u64),
    Open,
    /// Before a chunk's size, in a chunk, before the line's end that closes one, after the last.
    Size,
    Chunk(u64),
    Close,
    Tail,
    Done,
}

impl Body {
    /// The next of the file's bytes in `buf`, taken from its front; what isn't whole yet stays.
    fn next<'a>(&mut self, buf: &mut &'a [u8]) -> Result<Option<&'a [u8]>, Error> {
        fn line<'a>(buf: &mut &'a [u8]) -> Result<Option<&'a [u8]>, Error> {
            let Some(end) = buf.windows(2).position(|w| w == b"\r\n") else {
                return if buf.len() > HEAD_MOST {
                    Err(Error::NotHttp)
                } else {
                    Ok(None)
                };
            };
            let line = &buf[..end];
            *buf = &buf[end + 2..];
            Ok(Some(line))
        }
        loop {
            match self {
                Body::Open if !buf.is_empty() => return Ok(Some(std::mem::take(buf))),
                Body::Left(n) | Body::Chunk(n) if *n > 0 && !buf.is_empty() => {
                    let (piece, rest) =
                        buf.split_at(usize::try_from(*n).unwrap_or(usize::MAX).min(buf.len()));
                    *n -= piece.len() as u64;
                    *buf = rest;
                    return Ok(Some(piece));
                }
                Body::Chunk(0) => *self = Body::Close,
                Body::Close => match line(buf)? {
                    Some(b"") => *self = Body::Size,
                    Some(_) => return Err(Error::NotHttp),
                    None => return Ok(None),
                },
                Body::Size => {
                    let Some(size) = line(buf)? else {
                        return Ok(None);
                    };
                    let size = std::str::from_utf8(size).ok();
                    let size = size.and_then(|l| l.split(';').next());
                    let size = size.and_then(|l| u64::from_str_radix(l.trim(), 16).ok());
                    *self = match size.ok_or(Error::NotHttp)? {
                        0 => Body::Tail,
                        n => Body::Chunk(n),
                    };
                }
                Body::Tail => match line(buf)? {
                    Some(b"") => *self = Body::Done,
                    Some(_) => {}
                    None => return Ok(None),
                },
                _ => return Ok(None),
            }
        }
    }
}

/// `text` as one value of an address's query.
pub fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

/// The value of `name` in an address's query.
pub fn query(query: &str, name: &str) -> Option<String> {
    let value = query
        .split('#')
        .next()?
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(n, _)| *n == name)?
        .1;
    let (mut out, mut rest) = (Vec::with_capacity(value.len()), value.as_bytes());
    while let [b, after @ ..] = rest {
        rest = after;
        out.push(match b {
            b'+' => b' ',
            b'%' => {
                let hex = std::str::from_utf8(after.get(..2)?).ok()?;
                rest = &after[2..];
                u8::from_str_radix(hex, 16).ok()?
            }
            b => *b,
        });
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn chunks() {
        let whole = b"4\r\nab\r\n\r\n3;x=y\r\ncde\r\n0\r\n\r\n";
        assert_eq!(dechunk(whole).unwrap().unwrap(), b"ab\r\ncde");
        assert!((0..whole.len() - 4).all(|n| dechunk(&whole[..n]).unwrap().is_none()));
        assert!(dechunk(b"zz\r\n").is_err());
    }

    /// The last bytes and the end of the connection often come in one read.
    #[test]
    fn the_end_comes_with_the_last_bytes() {
        let read = |chunked, length, first: &[u8], last: &[u8]| {
            whole(chunked, length, first.to_vec(), |buf| {
                buf.extend_from_slice(last);
                Ok(false)
            })
        };
        assert_eq!(
            read(true, None, b"2\r\nab\r\n", b"0\r\n\r\n").unwrap(),
            b"ab"
        );
        assert_eq!(read(false, Some(2), b"a", b"b and more").unwrap(), b"ab");
        assert_eq!(read(false, None, b"a", b"b").unwrap(), b"ab");
        assert_eq!(read(true, None, b"2\r\nab\r\n", b""), Err(NetError::Reset));
        assert_eq!(read(false, Some(3), b"a", b"b"), Err(NetError::Reset));
    }

    /// Answers each of `answers` once, in turn, and gives what it was asked.
    pub(crate) fn served(answers: Vec<Vec<u8>>) -> (String, std::thread::JoinHandle<Vec<String>>) {
        use std::io::Read;
        let door = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let at = format!("http://{}", door.local_addr().unwrap());
        let asked = std::thread::spawn(move || {
            let one = |answer: Vec<u8>| {
                let (mut s, _) = door.accept().unwrap();
                let (mut asked, mut b) = (Vec::new(), [0; 1024]);
                // The head, and as much after it as it says.
                let whole = |asked: &[u8]| {
                    let text = String::from_utf8_lossy(asked).to_ascii_lowercase();
                    let Some((head, body)) = text.split_once("\r\n\r\n") else {
                        return false;
                    };
                    let size = head.split_once("\r\ncontent-length: ");
                    let size = size.and_then(|(_, rest)| rest.lines().next()?.parse().ok());
                    body.len() >= size.unwrap_or(0)
                };
                while !whole(&asked) {
                    let n = s.read(&mut b).unwrap();
                    asked.extend_from_slice(&b[..n]);
                }
                for piece in answer.chunks(7) {
                    if s.write_all(piece).is_err() {
                        break;
                    }
                }
                String::from_utf8(asked).unwrap()
            };
            answers.into_iter().map(one).collect()
        });
        (at, asked)
    }

    fn fetched(
        from: u64,
        limit: u64,
        answers: &[&str],
    ) -> (Result<Fetched, Error>, String, Vec<String>) {
        let (at, asked) = served(answers.iter().map(|a| a.as_bytes().to_vec()).collect());
        let mut to = Vec::new();
        let got = fetch(&format!("{at}/feed/app?x=1"), from, limit, &mut to, &|| {
            false
        });
        (got, String::from_utf8(to).unwrap(), asked.join().unwrap())
    }

    #[test]
    fn a_file_whole_in_parts_and_moved() {
        let whole = "HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\n0123456789";
        let got = |status, total, written| {
            Ok(Fetched {
                status,
                total,
                written,
            })
        };
        let (r, text, asked) = fetched(0, 10, &[whole]);
        assert_eq!((r, &*text), (got(200, Some(10), 10), "0123456789"));
        assert!(
            asked[0].starts_with("GET /feed/app?x=1 HTTP/1.1\r\n") && !asked[0].contains("range")
        );
        let part = "HTTP/1.1 206 P\r\ncontent-range: bytes 6-9/10\r\ncontent-length: 4\r\n\r\n6789";
        let moved = "HTTP/1.1 302 F\r\nlocation: /there\r\ncontent-length: 0\r\n\r\n";
        let (r, text, asked) = fetched(6, 10, &[moved, part]);
        assert_eq!((r, &*text), (got(206, Some(10), 4), "6789"));
        assert!(asked[1].starts_with("GET /there ") && asked[1].contains("range: bytes=6-\r\n"));
        // A server that knows no parts gives all of it again.
        assert_eq!(fetched(6, 10, &[whole]).0, got(200, Some(10), 10));
        let chunks = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n4\r\nab\r\n\r\n3;x\r\ncde\r\n0\r\n\r\n";
        let (r, text, _) = fetched(0, 10, &[chunks]);
        assert_eq!((r, &*text), (got(200, None, 7), "ab\r\ncde"));
        assert_eq!(
            fetched(0, 10, &["HTTP/1.1 404 No\r\n\r\nno"]).0,
            got(404, None, 0)
        );
    }

    #[test]
    fn never_more_than_allowed_nor_from_elsewhere() {
        let failed = |from, limit, answer: &str| {
            let (r, text, _) = fetched(from, limit, &[answer]);
            assert!(r.is_err() && text.len() as u64 <= limit, "{r:?}");
        };
        failed(
            0,
            9,
            "HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\n0123456789",
        );
        failed(0, 9, "HTTP/1.1 200 OK\r\n\r\n0123456789");
        failed(
            0,
            9,
            "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\na\r\n0123456789\r\n0\r\n\r\n",
        );
        failed(0, 99, "HTTP/1.1 200 OK\r\ncontent-length: 99\r\n\r\ncut");
        failed(
            6,
            99,
            "HTTP/1.1 206 P\r\ncontent-range: bytes 5-9/10\r\ncontent-length: 5\r\n\r\n56789",
        );
        failed(
            0,
            99,
            "HTTP/1.1 302 F\r\nlocation: http://updates.example/x\r\n\r\n",
        );
        for url in [
            "http://updates.example/x",
            "ftp://127.0.0.1/x",
            "https://a@b.example/x",
            "https://b.example/x y",
        ] {
            assert!(fetch(url, 0, 9, &mut Vec::new(), &|| false).is_err());
        }
        // Nothing comes and it was told to stop: it does, well before it would give up.
        let door = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/x", door.local_addr().unwrap());
        assert!(fetch(&url, 0, 9, &mut Vec::new(), &|| true).is_err());
    }

    #[test]
    fn queries() {
        let q = "code=a%2Fb+c&state=&x=%zz#code=no";
        assert_eq!(query(q, "code").as_deref(), Some("a/b c"));
        assert_eq!(query(q, "state").as_deref(), Some(""));
        assert!(query(q, "x").is_none() && query(q, "y").is_none());
        assert_eq!(
            query(&format!("v={}", escape("é &=")), "v").as_deref(),
            Some("é &=")
        );
    }

    #[test]
    fn heads() {
        let (h, at) = head(b"HTTP/1.1 101 Switching\r\nUpgrade: WebSocket\r\n\r\nrest")
            .unwrap()
            .unwrap();
        assert_eq!(
            (h.status, h.get("upgrade"), at),
            (101, Some("WebSocket"), 46)
        );
        assert!(head(b"SSH-2.0-OpenSSH").is_err() && head(b"HTT").unwrap().is_none());
    }
}
