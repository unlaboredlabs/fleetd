//! The desktop's keyring on Linux (GNOME Keyring, KWallet, KeePassXC): the Secret Service, over as much D-Bus as it
//! needs. A D-Bus library would be the link's largest dependency after TLS, for nine calls.
//!
//! <https://specifications.freedesktop.org/secret-service-spec/latest/>, <https://dbus.freedesktop.org/doc/dbus-specification.html>
use std::fmt::Write as _;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::linux::net::SocketAddrExt;
use std::os::unix::net::{SocketAddr, UnixStream};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use crate::seal::{Secret, wipe};

const NAME: &str = "org.freedesktop.secrets";
const SERVICE: &str = "org.freedesktop.Secret.Service";
const COLLECTION: &str = "org.freedesktop.Secret.Collection";
const ITEM: &str = "org.freedesktop.Secret.Item";
const PROMPT: &str = "org.freedesktop.Secret.Prompt";
const ROOT: &str = "/org/freedesktop/secrets";
/// "No object", where one is optional.
const NONE: &str = "/";

const WITHIN: Duration = Duration::from_secs(10);
/// A person types their keyring's password.
const PROMPT_WITHIN: Duration = Duration::from_secs(120);
/// Nothing the keyring answers for one key comes near it.
const MOST: usize = 1024 * 1024;

#[derive(Debug, PartialEq)]
pub enum Fail {
    /// This computer has no keyring.
    None,
    Said(String),
}

impl From<io::Error> for Fail {
    fn from(e: io::Error) -> Self {
        Fail::Said(match e.kind() {
            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut => {
                "Your keyring didn't answer.".into()
            }
            _ => format!("Your keyring can't be reached: {e}."),
        })
    }
}

pub fn words<T>(result: Result<T, Fail>) -> Result<T, Option<String>> {
    result.map_err(|e| match e {
        Fail::None => None,
        Fail::Said(why) => Some(why),
    })
}

fn odd() -> Fail {
    Fail::Said("Your keyring answered in a way this app doesn't understand.".into())
}

// ---- Messages ----

/// Values as D-Bus lays them out, little-endian, each aligned to its own size from the start of the body.
#[derive(Default)]
struct Enc(Vec<u8>);

impl Enc {
    fn align(&mut self, to: usize) {
        self.0.resize(self.0.len().next_multiple_of(to), 0);
    }
    fn u32(&mut self, v: u32) -> &mut Self {
        self.align(4);
        self.0.extend(v.to_le_bytes());
        self
    }
    fn bytes(&mut self, v: &[u8]) -> &mut Self {
        self.u32(v.len() as u32);
        self.0.extend(v);
        self
    }
    fn str(&mut self, v: &str) -> &mut Self {
        self.bytes(v.as_bytes());
        self.0.push(0);
        self
    }
    fn sig(&mut self, v: &str) -> &mut Self {
        self.0.push(v.len() as u8);
        self.0.extend(v.as_bytes());
        self.0.push(0);
        self
    }
    /// An array whose elements align to `to`; its length doesn't count the padding before the first.
    fn array(&mut self, to: usize, f: impl FnOnce(&mut Self)) -> &mut Self {
        self.u32(0);
        let at = self.0.len();
        self.align(to);
        let from = self.0.len();
        f(self);
        let len = (self.0.len() - from) as u32;
        self.0[at - 4..at].copy_from_slice(&len.to_le_bytes());
        self
    }
    /// `a{ss}`.
    fn pairs(&mut self, pairs: &[(&str, &str)]) -> &mut Self {
        self.array(8, |e| {
            for (k, v) in pairs {
                e.align(8);
                e.str(k).str(v);
            }
        })
    }
}

struct Dec<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Dec<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Dec { bytes, at: 0 }
    }
    fn align(&mut self, to: usize) {
        self.at = self.at.next_multiple_of(to);
    }
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let out = self.bytes.get(self.at..self.at.checked_add(n)?)?;
        self.at += n;
        Some(out)
    }
    fn u32(&mut self) -> Option<u32> {
        self.align(4);
        Some(u32::from_le_bytes(self.take(4)?.try_into().ok()?))
    }
    fn bytes(&mut self) -> Option<&'a [u8]> {
        let n = self.u32()? as usize;
        self.take(n)
    }
    fn str(&mut self) -> Option<&'a str> {
        let out = std::str::from_utf8(self.bytes()?).ok();
        self.take(1)?;
        out
    }
    fn sig(&mut self) -> Option<&'a str> {
        let n = self.take(1)?[0] as usize;
        let out = std::str::from_utf8(self.take(n)?).ok();
        self.take(1)?;
        out
    }
    /// `ao`, whose elements pad themselves.
    fn paths(&mut self) -> Option<Vec<String>> {
        let end = self.u32()? as usize + self.at;
        let mut out = Vec::new();
        while self.at < end {
            out.push(self.str()?.to_owned());
        }
        Some(out)
    }
}

/// A message as far as the client looks at it.
#[derive(Default)]
struct Got {
    kind: u8,
    reply_to: u32,
    path: String,
    member: String,
    error: String,
    body: Vec<u8>,
}

impl Drop for Got {
    fn drop(&mut self) {
        wipe(&mut self.body);
    }
}

fn message(serial: u32, path: &str, to: (&str, &str, &str), sig: &str, body: &[u8]) -> Vec<u8> {
    let (name, interface, member) = to;
    let mut e = Enc(vec![b'l', 1, 0, 1]);
    e.u32(body.len() as u32).u32(serial).array(8, |e| {
        for (field, kind, value) in [
            (1, "o", path),
            (2, "s", interface),
            (3, "s", member),
            (6, "s", name),
        ] {
            e.align(8);
            e.0.push(field);
            e.sig(kind).str(value);
        }
        if !sig.is_empty() {
            e.align(8);
            e.0.push(8);
            e.sig("g").sig(sig);
        }
    });
    e.align(8);
    e.0.extend(body);
    e.0
}

fn receive(from: &mut impl Read) -> Result<Got, Fail> {
    let mut head = [0u8; 16];
    from.read_exact(&mut head)?;
    let mut d = Dec::new(&head);
    d.at = 4;
    let (Some(body), Some(_), Some(fields)) = (d.u32(), d.u32(), d.u32()) else {
        return Err(odd());
    };
    let (body, fields) = (body as usize, fields as usize);
    if head[0] != b'l' || body > MOST || fields > MOST {
        return Err(odd());
    }
    let mut rest = vec![0; fields.next_multiple_of(8)];
    from.read_exact(&mut rest)?;
    let mut got = Got::default();
    got.kind = head[1];
    got.body = vec![0; body];
    from.read_exact(&mut got.body)?;
    let mut d = Dec::new(&rest[..fields]);
    let mut read = || -> Option<()> {
        while d.at < fields {
            d.align(8);
            let field = d.take(1)?[0];
            match (field, d.sig()?) {
                (1, "o") => got.path = d.str()?.into(),
                (3, "s") => got.member = d.str()?.into(),
                (4, "s") => got.error = d.str()?.into(),
                (5, "u") => got.reply_to = d.u32()?,
                (_, "s" | "o") => drop(d.str()?),
                (_, "g") => drop(d.sig()?),
                (_, "u") => drop(d.u32()?),
                _ => return None,
            }
        }
        Some(())
    };
    read().ok_or_else(odd)?;
    Ok(got)
}

// ---- The keyring ----

pub struct Keyring<'a> {
    bus: BufReader<UnixStream>,
    serial: u32,
    session: String,
    asks: &'a dyn Fn(bool),
    /// A prompt's end that came while another answer was awaited.
    done: Option<Got>,
}

/// The session's bus, where the desktop says it is, else where systemd puts it.
fn bus() -> Option<UnixStream> {
    let named = std::env::var("DBUS_SESSION_BUS_ADDRESS").unwrap_or_default();
    let at = |address: &str| {
        let list = address.strip_prefix("unix:")?;
        list.split(',')
            .find_map(|part| match part.split_once('=')? {
                ("path", path) => UnixStream::connect(PathBuf::from(path)).ok(),
                ("abstract", name) => {
                    UnixStream::connect_addr(&SocketAddr::from_abstract_name(name).ok()?).ok()
                }
                _ => None,
            })
    };
    named.split(';').find_map(at).or_else(|| {
        let uid = rustix::process::getuid().as_raw();
        (named.is_empty())
            .then(|| UnixStream::connect(format!("/run/user/{uid}/bus")).ok())
            .flatten()
    })
}

impl<'a> Keyring<'a> {
    /// `asks` hears when the desktop asks the person for the keyring's password, and when that is over.
    pub fn open(asks: &'a dyn Fn(bool)) -> Result<Self, Fail> {
        let bus = bus().ok_or(Fail::None)?;
        bus.set_read_timeout(Some(WITHIN))?;
        bus.set_write_timeout(Some(WITHIN))?;
        let mut k = Keyring {
            bus: BufReader::new(bus),
            serial: 0,
            session: String::new(),
            asks,
            done: None,
        };
        let mut hello = "\0AUTH EXTERNAL ".to_owned();
        for digit in rustix::process::getuid().as_raw().to_string().bytes() {
            let _ = write!(hello, "{digit:02x}");
        }
        hello.push_str("\r\n");
        k.bus.get_mut().write_all(hello.as_bytes())?;
        let mut line = String::new();
        (&mut k.bus).take(512).read_line(&mut line)?;
        if !line.starts_with("OK ") {
            return Err(Fail::None);
        }
        k.bus.get_mut().write_all(b"BEGIN\r\n")?;
        k.dbus("Hello", "", &[])?;
        // The words cross the person's own bus, which nobody else can read: no cipher on top.
        let mut body = Enc::default();
        body.str("plain").sig("s").str("");
        let opened = k.ask(ROOT, SERVICE, "OpenSession", "sv", &body.0)?;
        let mut d = Dec::new(&opened.body);
        let session = d.sig().and_then(|_| d.str()).and_then(|_| d.str());
        k.session = session.ok_or_else(odd)?.to_owned();
        Ok(k)
    }

    fn dbus(&mut self, member: &str, sig: &str, body: &[u8]) -> Result<Got, Fail> {
        let to = ("org.freedesktop.DBus", "org.freedesktop.DBus", member);
        self.send("/org/freedesktop/DBus", to, sig, body)
    }

    fn ask(
        &mut self,
        path: &str,
        interface: &str,
        member: &str,
        sig: &str,
        body: &[u8],
    ) -> Result<Got, Fail> {
        self.send(path, (NAME, interface, member), sig, body)
    }

    fn send(
        &mut self,
        path: &str,
        to: (&str, &str, &str),
        sig: &str,
        body: &[u8],
    ) -> Result<Got, Fail> {
        self.serial += 1;
        let mut out = message(self.serial, path, to, sig, body);
        let sent = self.bus.get_mut().write_all(&out);
        wipe(&mut out);
        sent?;
        let until = Instant::now() + WITHIN;
        while Instant::now() < until {
            let got = receive(&mut self.bus)?;
            match got.kind {
                2 if got.reply_to == self.serial => return Ok(got),
                3 if got.reply_to == self.serial => {
                    let gone = ["ServiceUnknown", "NameHasNoOwner", "Spawn."];
                    if gone.iter().any(|g| got.error.contains(g)) {
                        return Err(Fail::None);
                    }
                    let said = Dec::new(&got.body).str().unwrap_or(&got.error);
                    return Err(Fail::Said(format!("Your keyring said: {said}")));
                }
                4 if got.member == "Completed" => self.done = Some(got),
                _ => {}
            }
        }
        Err(io::Error::from(io::ErrorKind::TimedOut).into())
    }

    /// Has the desktop ask the person, and gives the prompt's own answer.
    fn prompt(&mut self, prompt: &str) -> Result<String, Fail> {
        (self.asks)(true);
        let answer = self.prompted(prompt);
        (self.asks)(false);
        answer
    }

    fn prompted(&mut self, prompt: &str) -> Result<String, Fail> {
        let mut rule = Enc::default();
        rule.str(&format!(
            "type='signal',sender='{NAME}',interface='{PROMPT}',member='Completed',path='{prompt}'"
        ));
        self.dbus("AddMatch", "s", &rule.0)?;
        let mut window = Enc::default();
        window.str("");
        self.ask(prompt, PROMPT, "Prompt", "s", &window.0)?;
        let until = Instant::now() + PROMPT_WITHIN;
        self.bus.get_ref().set_read_timeout(Some(PROMPT_WITHIN))?;
        let got = loop {
            let got = match self.done.take() {
                Some(got) => got,
                None => receive(&mut self.bus)?,
            };
            if got.kind == 4 && got.member == "Completed" && got.path == prompt {
                break got;
            }
            if Instant::now() >= until {
                return Err(io::Error::from(io::ErrorKind::TimedOut).into());
            }
        };
        self.bus.get_ref().set_read_timeout(Some(WITHIN))?;
        let mut d = Dec::new(&got.body);
        if d.u32() != Some(0) {
            return Err(Fail::Said("Your keyring stayed locked.".into()));
        }
        // An object, for what the prompt made; anything else is not looked at.
        Ok(match d.sig() {
            Some("o") => d.str().unwrap_or(NONE).to_owned(),
            _ => NONE.to_owned(),
        })
    }

    fn unlock(&mut self, path: &str) -> Result<(), Fail> {
        let mut body = Enc::default();
        body.array(4, |e| {
            e.str(path);
        });
        let got = self.ask(ROOT, SERVICE, "Unlock", "ao", &body.0)?;
        let mut d = Dec::new(&got.body);
        let prompt = d.paths().and_then(|_| d.str()).ok_or_else(odd)?.to_owned();
        if prompt != NONE {
            self.prompt(&prompt)?;
        }
        Ok(())
    }

    fn find(&mut self, attributes: &[(&str, &str)]) -> Result<Option<String>, Fail> {
        let mut body = Enc::default();
        body.pairs(attributes);
        let got = self.ask(ROOT, SERVICE, "SearchItems", "a{ss}", &body.0)?;
        let mut d = Dec::new(&got.body);
        let (open, locked) = (d.paths().ok_or_else(odd)?, d.paths().ok_or_else(odd)?);
        if let Some(item) = open.into_iter().next() {
            return Ok(Some(item));
        }
        let Some(item) = locked.into_iter().next() else {
            return Ok(None);
        };
        self.unlock(&item)?;
        Ok(Some(item))
    }

    pub fn get(&mut self, attributes: &[(&str, &str)]) -> Result<Option<Secret>, Fail> {
        let Some(item) = self.find(attributes)? else {
            return Ok(None);
        };
        let mut body = Enc::default();
        body.str(&self.session);
        let got = self.ask(&item, ITEM, "GetSecret", "o", &body.0)?;
        // (session, parameters, value, content type)
        let mut d = Dec::new(&got.body);
        let value = d.str().and_then(|_| d.bytes()).and_then(|_| d.bytes());
        let value = value
            .and_then(|v| std::str::from_utf8(v).ok())
            .ok_or_else(odd)?;
        Ok(Some(Secret::new(value)))
    }

    /// Where new items go, made and unlocked if it has to be.
    pub fn ready(&mut self) -> Result<String, Fail> {
        let mut alias = Enc::default();
        alias.str("default");
        let got = self.ask(ROOT, SERVICE, "ReadAlias", "s", &alias.0)?;
        let mut collection = Dec::new(&got.body).str().ok_or_else(odd)?.to_owned();
        if collection == NONE {
            // A desktop on which nothing was ever kept.
            let mut body = Enc::default();
            body.array(8, |e| {
                e.align(8);
                e.str("org.freedesktop.Secret.Collection.Label");
                e.sig("s").str("Login");
            });
            body.str("default");
            let got = self.ask(ROOT, SERVICE, "CreateCollection", "a{sv}s", &body.0)?;
            let mut d = Dec::new(&got.body);
            let (made, prompt) = (d.str().ok_or_else(odd)?, d.str().ok_or_else(odd)?);
            collection = if prompt == NONE {
                made.to_owned()
            } else {
                self.prompt(prompt)?
            };
        }
        self.unlock(&collection)?;
        Ok(collection)
    }

    pub fn set(
        &mut self,
        label: &str,
        attributes: &[(&str, &str)],
        key: &Secret,
    ) -> Result<(), Fail> {
        let collection = self.ready()?;
        // Room from the start: no half of the key left behind by a buffer that grew.
        let mut body = Enc(Vec::with_capacity(1024 + label.len() + key.bytes().len()));
        body.array(8, |e| {
            e.align(8);
            e.str("org.freedesktop.Secret.Item.Label");
            e.sig("s").str(label);
            e.align(8);
            e.str("org.freedesktop.Secret.Item.Attributes");
            e.sig("a{ss}").pairs(attributes);
        });
        body.align(8);
        body.str(&self.session)
            .bytes(&[])
            .bytes(key.bytes())
            .str("text/plain")
            .u32(1);
        let made = self.ask(
            &collection,
            COLLECTION,
            "CreateItem",
            "a{sv}(oayays)b",
            &body.0,
        );
        wipe(&mut body.0);
        let made = made?;
        let mut d = Dec::new(&made.body);
        let prompt = d.str().and_then(|_| d.str()).ok_or_else(odd)?.to_owned();
        if prompt != NONE {
            self.prompt(&prompt)?;
        }
        Ok(())
    }

    pub fn remove(&mut self, attributes: &[(&str, &str)]) -> Result<(), Fail> {
        if let Some(item) = self.find(attributes)? {
            let got = self.ask(&item, ITEM, "Delete", "", &[])?;
            let prompt = Dec::new(&got.body).str().unwrap_or(NONE).to_owned();
            if prompt != NONE {
                self.prompt(&prompt)?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A message to the client: `kind` 2 answers the call `reply_to`, 4 is a signal.
    fn said(kind: u8, reply_to: u32, path: &str, member: &str, body: &[u8]) -> Vec<u8> {
        let mut e = Enc(vec![b'l', kind, 0, 1]);
        e.u32(body.len() as u32).u32(1).array(8, |e| {
            for (field, value) in [(1, path), (3, member)] {
                e.align(8);
                e.0.push(field);
                e.sig(if field == 1 { "o" } else { "s" }).str(value);
            }
            e.align(8);
            e.0.push(5);
            e.sig("u").u32(reply_to);
        });
        e.align(8);
        e.0.extend(body);
        e.0
    }

    /// Another thread's prompt may have unlocked the keyring already: then this one is done before its call is answered.
    #[test]
    fn a_prompt_done_before_its_call_is_answered() {
        let (ours, mut theirs) = UnixStream::pair().unwrap();
        let mut done = Enc::default();
        done.u32(0).sig("o").str("/made");
        for m in [
            said(2, 1, "/", "", &[]),
            said(4, 0, "/another", "Completed", &[]),
            said(4, 0, "/prompt", "Completed", &done.0),
            said(2, 2, "/", "", &[]),
        ] {
            theirs.write_all(&m).unwrap();
        }
        // Waiting for more then ends at once, not after two minutes.
        theirs.shutdown(std::net::Shutdown::Write).unwrap();
        let mut keyring = Keyring {
            bus: BufReader::new(ours),
            serial: 0,
            session: String::new(),
            asks: &|_| {},
            done: None,
        };
        assert_eq!(keyring.prompt("/prompt"), Ok("/made".to_owned()));
    }
}
