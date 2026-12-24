//! WebSocket frames (RFC 6455, the client's side) and the hub's own compression inside them: Binary frames of raw
//! DEFLATE with the sync flush's last four bytes cut, one stream for the whole connection coming in, one per message
//! going out (fleetd/src/hub/link/deflate.ts, app/desktop/src/main/hub/transport.ts).
use miniz_oxide::deflate::core::{
    CompressorOxide, TDEFLFlush, compress_to_output, create_comp_flags_from_zip_params,
};
use miniz_oxide::inflate::TINFLStatus;
use miniz_oxide::inflate::core::{DecompressorOxide, decompress, inflate_flags};
use ring::rand::{SecureRandom, SystemRandom};

/// The hub's own cap on a message, either way.
pub const MESSAGE_MOST: usize = 64 * 1024 * 1024;

pub const TEXT: u8 = 1;
pub const BINARY: u8 = 2;
pub const CLOSE: u8 = 8;
pub const PING: u8 = 9;
pub const PONG: u8 = 10;

#[derive(Debug, PartialEq)]
pub enum Got<'a> {
    Text(&'a [u8]),
    Close { code: u16, reason: String },
    Ping(&'a [u8]),
    Pong,
}

/// The frames in what has arrived, in place: a frame's bytes are read where the socket put them.
#[derive(Default)]
pub struct Reader {
    /// What the socket gave; `at` is how much of it is done with.
    pub buf: Vec<u8>,
    at: usize,
    /// A message in several frames, and the kind its first one named.
    parts: Vec<u8>,
    /// The last such message, whole, while it is read.
    joined: Vec<u8>,
    kind: Option<u8>,
    inflate: Option<Box<Inflate>>,
}

/// What a kept buffer may hold on to after a big message.
const KEEP: usize = 64 * 1024;

impl Reader {
    /// A frame has begun and not all come.
    pub fn midway(&self) -> bool {
        self.at < self.buf.len()
    }

    /// The next whole message or control frame; `Ok(None)` when more has to come first.
    pub fn take(&mut self) -> Result<Option<Got<'_>>, &'static str> {
        loop {
            let Some((head, len)) = header(&self.buf[self.at..])? else {
                return Ok(self.tidy());
            };
            let from = self.at + head;
            if self.buf.len() - from < len {
                return Ok(self.tidy());
            }
            let first = self.buf[self.at];
            let (fin, op) = (first & 0x80 != 0, first & 0x0f);
            self.at = from + len;
            let body = from..from + len;
            if op >= 8 {
                if !fin || len > 125 {
                    return Err("a control frame is malformed");
                }
                let body = &self.buf[body];
                match op {
                    CLOSE => {
                        let code = body
                            .get(..2)
                            .map_or(1005, |c| u16::from_be_bytes([c[0], c[1]]));
                        return Ok(Some(Got::Close {
                            code,
                            reason: String::from_utf8_lossy(body.get(2..).unwrap_or(&[]))
                                .into_owned(),
                        }));
                    }
                    PING => return Ok(Some(Got::Ping(body))),
                    PONG => return Ok(Some(Got::Pong)),
                    _ => return Err("a control frame is of an unknown kind"),
                }
            }
            let kind = match (op, self.kind) {
                (0, Some(kind)) => kind,
                (TEXT | BINARY, None) => op,
                _ => return Err("a message's frames are out of order"),
            };
            let whole = fin && self.kind.is_none();
            if !whole {
                if self.parts.len() + len > MESSAGE_MOST {
                    return Err("a message is too big");
                }
                self.parts.extend_from_slice(&self.buf[body.clone()]);
                self.kind = Some(kind);
                if !fin {
                    continue;
                }
                self.kind = None;
            }
            if !whole {
                self.joined = std::mem::take(&mut self.parts);
            }
            let body: &[u8] = if whole { &self.buf[body] } else { &self.joined };
            if kind == TEXT {
                return Ok(Some(Got::Text(body)));
            }
            return self
                .inflate
                .get_or_insert_with(Box::default)
                .message(body)
                .map(|text| Some(Got::Text(text)));
        }
    }

    /// Drops what is done with, once what is left has to wait for more.
    fn tidy<T>(&mut self) -> Option<T> {
        if self.at > 0 {
            self.buf.drain(..self.at);
            self.at = 0;
        }
        if self.buf.is_empty() && self.buf.capacity() > KEEP {
            self.buf = Vec::new();
        }
        self.joined = Vec::new();
        None
    }
}

/// A frame's header: its own length and its body's.
fn header(b: &[u8]) -> Result<Option<(usize, usize)>, &'static str> {
    let [first, second, ..] = *b else {
        return Ok(None);
    };
    if first & 0x70 != 0 || second & 0x80 != 0 {
        return Err("a frame asks for something never agreed on");
    }
    let (head, len) = match second {
        126 => match b.get(2..4) {
            Some(l) => (4, u16::from_be_bytes([l[0], l[1]]) as u64),
            None => return Ok(None),
        },
        127 => match b.get(2..10).and_then(|l| l.try_into().ok()) {
            Some(l) => (10, u64::from_be_bytes(l)),
            None => return Ok(None),
        },
        n => (2, n as u64),
    };
    if len > MESSAGE_MOST as u64 {
        return Err("a frame is too big");
    }
    Ok(Some((head, len as usize)))
}

const WINDOW: usize = 32 * 1024;
/// The inflated text is written on after the last one until here, then the window moves back to the front: a small
/// message costs no copy of the 32 KB before it.
const TURN: usize = 96 * 1024;

struct Inflate {
    state: DecompressorOxide,
    /// The last messages inflated, the newest ending at `end`; DEFLATE refers back to 32 KB of them.
    out: Vec<u8>,
    end: usize,
}

impl Default for Inflate {
    fn default() -> Self {
        Inflate {
            state: DecompressorOxide::new(),
            out: Vec::new(),
            end: 0,
        }
    }
}

impl Inflate {
    fn message(&mut self, body: &[u8]) -> Result<&[u8], &'static str> {
        if self.end >= TURN {
            self.out.copy_within(self.end - WINDOW..self.end, 0);
            self.end = WINDOW;
            if self.out.len() > 2 * TURN {
                self.out.truncate(WINDOW);
                self.out.shrink_to_fit();
            }
        }
        let from = self.end;
        for mut input in [body, &[0, 0, 0xff, 0xff]] {
            loop {
                if self.out.len() - self.end < 1024 {
                    let size = (self.out.len() * 2).max(TURN + WINDOW);
                    self.out.resize(size, 0);
                }
                let flags = inflate_flags::TINFL_FLAG_HAS_MORE_INPUT
                    | inflate_flags::TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF;
                let (status, read, wrote) =
                    decompress(&mut self.state, input, &mut self.out, self.end, flags);
                input = &input[read..];
                self.end += wrote;
                if self.end - from > MESSAGE_MOST {
                    return Err("a message is too big");
                }
                match status {
                    TINFLStatus::HasMoreOutput => {
                        let size = self.out.len() * 2;
                        self.out.resize(size, 0);
                    }
                    TINFLStatus::NeedsMoreInput if input.is_empty() => break,
                    TINFLStatus::NeedsMoreInput => {}
                    _ => return Err("a compressed message is broken"),
                }
            }
        }
        Ok(&self.out[from..self.end])
    }
}

/// `text` as one compressed message of its own.
fn deflate(text: &[u8]) -> Option<Vec<u8>> {
    let mut state = Box::new(CompressorOxide::new(create_comp_flags_from_zip_params(
        1, -15, 0,
    )));
    let mut out = Vec::with_capacity(text.len() * 3 / 4 + 1024);
    compress_to_output(&mut state, text, TDEFLFlush::Sync, |b| {
        out.extend_from_slice(b);
        true
    });
    out.ends_with(&[0, 0, 0xff, 0xff]).then(|| {
        out.truncate(out.len() - 4);
        out
    })
}

/// Frames on their way out, masked as they are put in.
pub struct Writer {
    pub buf: Vec<u8>,
    pub at: usize,
    random: SystemRandom,
    masks: [u8; 256],
    used: usize,
}

impl Default for Writer {
    fn default() -> Self {
        Writer {
            buf: Vec::new(),
            at: 0,
            random: SystemRandom::new(),
            masks: [0; 256],
            used: 256,
        }
    }
}

impl Writer {
    pub fn is_empty(&self) -> bool {
        self.at == self.buf.len()
    }

    /// `n` more bytes are off our hands.
    pub fn wrote(&mut self, n: usize) {
        self.at += n;
        if self.is_empty() {
            self.at = 0;
            if self.buf.capacity() > KEEP {
                self.buf = Vec::new();
            } else {
                self.buf.clear();
            }
        }
    }

    pub fn text(&mut self, text: &str, compress: bool) {
        match compress.then(|| deflate(text.as_bytes())).flatten() {
            Some(small) => self.frame(BINARY, &small),
            None => self.frame(TEXT, text.as_bytes()),
        }
    }

    pub fn frame(&mut self, op: u8, body: &[u8]) {
        if self.used == self.masks.len() {
            // No randomness from the system: a fixed mask still makes a frame the hub reads.
            let _ = self.random.fill(&mut self.masks);
            self.used = 0;
        }
        let m = &self.masks[self.used..self.used + 4];
        let mask = [m[0], m[1], m[2], m[3]];
        self.used += 4;
        self.buf.reserve(body.len() + 14);
        self.buf.push(0x80 | op);
        match body.len() {
            n @ ..126 => self.buf.push(0x80 | n as u8),
            n @ ..65536 => {
                self.buf.push(0x80 | 126);
                self.buf.extend_from_slice(&(n as u16).to_be_bytes());
            }
            n => {
                self.buf.push(0x80 | 127);
                self.buf.extend_from_slice(&(n as u64).to_be_bytes());
            }
        }
        self.buf.extend_from_slice(&mask);
        let from = self.buf.len();
        self.buf.extend_from_slice(body);
        for (i, b) in self.buf[from..].iter_mut().enumerate() {
            *b ^= mask[i & 3];
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The hub's side: one compressor for the whole connection, each message flushed and its tail cut.
    fn hub(state: &mut CompressorOxide, text: &str) -> Vec<u8> {
        let mut body = Vec::new();
        compress_to_output(state, text.as_bytes(), TDEFLFlush::Sync, |b| {
            body.extend_from_slice(b);
            true
        });
        body.truncate(body.len() - 4);
        frame(0x80 | BINARY, &body)
    }

    fn frame(first: u8, body: &[u8]) -> Vec<u8> {
        let mut out = vec![first, 127];
        out.extend_from_slice(&(body.len() as u64).to_be_bytes());
        out.extend_from_slice(body);
        out
    }

    #[test]
    fn reads_one_stream_over_many_messages_however_it_is_cut() {
        let mut state = CompressorOxide::new(create_comp_flags_from_zip_params(3, -15, 0));
        let sent: Vec<String> = (0..400)
            .map(|i| {
                format!(
                    "message {i} {}",
                    "words that come again ".repeat(i * i % 997)
                )
            })
            .collect();
        let big = "x1y2".repeat(700_000);
        let mut wire = frame(0x80 | TEXT, b"plain");
        wire.extend(frame(TEXT, b"in "));
        wire.extend(frame(0x80 | PING, b"p"));
        wire.extend(frame(0x80, b"two"));
        for text in &sent {
            wire.extend(hub(&mut state, text));
        }
        wire.extend(hub(&mut state, &big));
        wire.extend(hub(&mut state, "after"));
        wire.extend(frame(0x80 | CLOSE, b"\x03\xf4updating to 9"));
        let (mut r, mut got, mut pings, mut closed) = (Reader::default(), Vec::new(), 0, None);
        for piece in wire.chunks(4093) {
            r.buf.extend_from_slice(piece);
            while let Some(g) = r.take().unwrap() {
                match g {
                    Got::Text(t) => got.push(String::from_utf8(t.to_vec()).unwrap()),
                    Got::Ping(b) => pings += b.len(),
                    Got::Pong => {}
                    Got::Close { code, reason } => closed = Some((code, reason)),
                }
            }
        }
        let want: Vec<String> = ["plain".into(), "in two".into()]
            .into_iter()
            .chain(sent)
            .chain([big, "after".into()])
            .collect();
        assert!(got == want, "{} of {}", got.len(), want.len());
        assert_eq!((pings, closed), (1, Some((1012, "updating to 9".into()))));
        assert!(!r.midway());
    }

    #[test]
    fn refuses_broken_frames() {
        for bad in [
            vec![0xC1, 0],
            vec![0x81, 0x80],
            vec![0x80, 1, 0],
            vec![0x09, 0],
            vec![0x82, 3, 0xff, 0xff, 0xff],
            frame(0x81, &[])[..2]
                .iter()
                .copied()
                .chain([0xff; 8])
                .collect(),
        ] {
            let mut r = Reader {
                buf: bad.clone(),
                ..Reader::default()
            };
            assert!(r.take().is_err(), "{bad:?}");
        }
    }

    #[test]
    fn what_it_sends_reads_back() {
        let text = "é".repeat(40_000);
        let small = deflate(text.as_bytes()).unwrap();
        assert!(small.len() < 2_000);
        assert_eq!(Inflate::default().message(&small).unwrap(), text.as_bytes());
    }
}
