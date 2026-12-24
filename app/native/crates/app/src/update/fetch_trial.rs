//! Stands in for `link::http::fetch` until that lands: plain HTTP from this machine only.
use std::io::{BufRead as _, BufReader, Read as _, Write};

#[derive(Debug)]
pub struct Error;
pub struct Fetched {
    pub status: u16,
}

pub fn fetch(
    url: &str,
    _from: u64,
    limit: u64,
    to: &mut dyn Write,
    _stop: &dyn Fn() -> bool,
) -> Result<Fetched, Error> {
    let rest = url.strip_prefix("http://").ok_or(Error)?;
    let (host, path) = rest.split_once('/').ok_or(Error)?;
    if !host.starts_with("127.0.0.1:") {
        return Err(Error);
    }
    let mut stream = std::net::TcpStream::connect(host).map_err(|_| Error)?;
    write!(
        stream,
        "GET /{path} HTTP/1.1\r\nhost: {host}\r\nconnection: close\r\n\r\n"
    )
    .map_err(|_| Error)?;
    let mut from = BufReader::new(stream);
    let (mut status, mut length, mut line) = (0, None, String::new());
    loop {
        line.clear();
        from.read_line(&mut line).map_err(|_| Error)?;
        let l = line.trim();
        if l.is_empty() {
            break;
        }
        if l.starts_with("HTTP/") {
            status = l
                .split(' ')
                .nth(1)
                .and_then(|s| s.parse().ok())
                .ok_or(Error)?;
        } else if let Some((n, v)) = l.split_once(':')
            && n.eq_ignore_ascii_case("content-length")
        {
            length = v.trim().parse::<u64>().ok();
        }
    }
    if length.is_none_or(|l| l > limit) {
        return if status == 200 {
            Err(Error)
        } else {
            Ok(Fetched { status })
        };
    }
    let got = std::io::copy(&mut from.take(limit), to).map_err(|_| Error)?;
    if Some(got) != length {
        Err(Error)
    } else {
        Ok(Fetched { status })
    }
}
