//! As much HTTP/1.1 as fleetd's services need: one request, one JSON answer, no redirect ever followed. Every request
//! here carries a code or a key, which must not go anywhere but the address it was meant for.
use std::fmt::Write as _;
use std::time::{Duration, Instant};

use crate::address::Origin;
use crate::net::{self, NetError, Stop, Stream, Wait};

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

/// Sends `request` and reads the answer's head; what came after it is left in the buffer. `None`: `stop` said so.
pub fn ask(
    stream: &mut Stream,
    request: &[u8],
    wait: &Wait,
    until: Instant,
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
        if wait
            .on(Some((stream.fd(), write)), Some(until), || false)
            .waker
            && stop()
        {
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
    if let Some(body) = body {
        let _ = write!(
            request,
            "content-type: application/json\r\ncontent-length: {}\r\n",
            body.len()
        );
    }
    request.push_str("\r\n");
    request.push_str(body.unwrap_or(""));
    let Some((head, mut buf)) = ask(&mut stream, request.as_bytes(), &wait, until, never)? else {
        return Err(NetError::TimedOut);
    };
    let length = head
        .get("content-length")
        .and_then(|l| l.parse::<usize>().ok());
    let chunked = head
        .get("transfer-encoding")
        .is_some_and(|t| t.eq_ignore_ascii_case("chunked"));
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
            stream.close();
            return Ok((head.status, body));
        }
        if !stream.read(&mut buf)? {
            // No length said: the answer ends with the connection.
            return if !chunked && length.is_none_or(|l| buf.len() >= l) {
                Ok((head.status, buf))
            } else {
                Err(NetError::Reset)
            };
        }
        wait.on(
            Some((stream.fd(), stream.wants_write())),
            Some(until),
            || false,
        );
        if Instant::now() >= until {
            return Err(NetError::TimedOut);
        }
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
mod tests {
    use super::*;

    #[test]
    fn chunks() {
        let whole = b"4\r\nab\r\n\r\n3;x=y\r\ncde\r\n0\r\n\r\n";
        assert_eq!(dechunk(whole).unwrap().unwrap(), b"ab\r\ncde");
        assert!((0..whole.len() - 4).all(|n| dechunk(&whole[..n]).unwrap().is_none()));
        assert!(dechunk(b"zz\r\n").is_err());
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
