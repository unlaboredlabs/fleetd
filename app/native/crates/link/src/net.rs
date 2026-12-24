//! Sockets without a runtime: a stream that never blocks, the poll that waits for it, and the wake that ends the wait.
use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs};
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, mpsc};
use std::time::{Duration, Instant};

use rustix::buffer::spare_capacity;
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use rustls::pki_types::ServerName;

use crate::address::Origin;

/// Why a connection failed, as far as the words for it differ (explain.rs).
#[derive(Clone, Debug, PartialEq)]
pub enum NetError {
    Refused,
    NotFound,
    TimedOut,
    NoRoute,
    Reset,
    Tls(String),
    /// Something answered that doesn't speak HTTP.
    NotHttp,
    /// An HTTP answer that wasn't the one asked for.
    Status(u16),
    Other(String),
}

impl From<io::Error> for NetError {
    fn from(e: io::Error) -> Self {
        use io::ErrorKind as K;
        if let Some(tls) = e.get_ref().and_then(|e| e.downcast_ref::<rustls::Error>()) {
            return NetError::Tls(tls_words(tls));
        }
        match e.kind() {
            K::ConnectionRefused => NetError::Refused,
            K::TimedOut => NetError::TimedOut,
            K::HostUnreachable | K::NetworkUnreachable | K::NetworkDown => NetError::NoRoute,
            K::ConnectionReset | K::ConnectionAborted | K::BrokenPipe | K::UnexpectedEof => {
                NetError::Reset
            }
            _ => NetError::Other(e.to_string()),
        }
    }
}

fn tls_words(e: &rustls::Error) -> String {
    match e {
        rustls::Error::InvalidCertificate(why) => format!("certificate not trusted: {why:?}"),
        rustls::Error::InvalidMessage(_) => "it doesn't speak TLS".into(),
        e => e.to_string(),
    }
}

/// Ends another thread's `Wait` from outside. Many wakes before it looks cost one write.
#[derive(Clone)]
pub struct Waker(Arc<WakerInner>);

struct WakerInner {
    end: UnixStream,
    /// The other side is waiting, or about to: only then does a wake need a byte.
    asleep: AtomicBool,
}

impl Waker {
    pub fn wake(&self) {
        if self.0.asleep.swap(false, Ordering::SeqCst) {
            let _ = (&self.0.end).write(&[1]);
        }
    }
}

/// One thread's wait: on a socket, on its waker, and on the clock, all at once.
pub struct Wait {
    end: UnixStream,
    waker: Waker,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Woken {
    pub socket: bool,
    pub waker: bool,
}

impl Wait {
    pub fn new() -> io::Result<Self> {
        let (end, other) = UnixStream::pair()?;
        end.set_nonblocking(true)?;
        other.set_nonblocking(true)?;
        Ok(Wait {
            end,
            waker: Waker(Arc::new(WakerInner {
                end: other,
                asleep: AtomicBool::new(false),
            })),
        })
    }

    pub fn waker(&self) -> Waker {
        self.waker.clone()
    }

    /// Waits for `socket` (to write too, when `write`), a wake, or `until`. `pending` is asked once a wake can no
    /// longer be missed: true means there is something to do already.
    pub fn on(
        &self,
        socket: Option<(BorrowedFd<'_>, bool)>,
        until: Option<Instant>,
        pending: impl FnOnce() -> bool,
    ) -> Woken {
        self.waker.0.asleep.store(true, Ordering::SeqCst);
        if pending() {
            self.waker.0.asleep.store(false, Ordering::SeqCst);
            self.drain();
            return Woken {
                socket: false,
                waker: true,
            };
        }
        let mut fds = [
            PollFd::new(&self.end, PollFlags::IN),
            PollFd::new(&self.end, PollFlags::empty()),
        ];
        let mut n = 1;
        if let Some((fd, write)) = socket {
            fds[1] = PollFd::from_borrowed_fd(
                fd,
                if write {
                    PollFlags::IN | PollFlags::OUT
                } else {
                    PollFlags::IN
                },
            );
            n = 2;
        }
        let timeout = until.map(|t| {
            let left = t.saturating_duration_since(Instant::now());
            Timespec {
                tv_sec: left.as_secs() as _,
                tv_nsec: left.subsec_nanos() as _,
            }
        });
        let _ = poll(&mut fds[..n], timeout.as_ref());
        self.waker.0.asleep.store(false, Ordering::SeqCst);
        let woken = Woken {
            waker: !fds[0].revents().is_empty(),
            socket: n == 2 && !fds[1].revents().is_empty(),
        };
        if woken.waker {
            self.drain();
        }
        woken
    }

    fn drain(&self) {
        let mut sink = [0u8; 64];
        while matches!((&self.end).read(&mut sink), Ok(n) if n == sink.len()) {}
    }
}

/// The TLS set-up, made once and only when an https address is dialled: the system's own trusted certificates.
fn tls_config() -> Result<Arc<rustls::ClientConfig>, NetError> {
    static CONFIG: OnceLock<Option<Arc<rustls::ClientConfig>>> = OnceLock::new();
    let make = || {
        use rustls_platform_verifier::BuilderVerifierExt;
        #[allow(deprecated)] // Its replacement is aws-lc, eight times the size.
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut config = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .ok()?
            .with_platform_verifier()
            .ok()?
            .with_no_client_auth();
        // One server per workspace and one for sign-in: a couple of tickets, not the default's 256.
        config.resumption = rustls::client::Resumption::in_memory_sessions(4);
        Some(Arc::new(config))
    };
    CONFIG
        .get_or_init(make)
        .clone()
        .ok_or_else(|| NetError::Tls("this computer's trusted certificates can't be read".into()))
}

/// Whom the certificate has to name: an IPv6 address without the brackets it has in a URL.
fn server_name(host: &str) -> Result<ServerName<'static>, NetError> {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    ServerName::try_from(host.to_owned()).map_err(|_| NetError::NotFound)
}

/// A connected socket, TLS or not, that never blocks.
pub struct Stream {
    socket: TcpStream,
    tls: Option<Box<rustls::ClientConnection>>,
    /// Bytes that crossed the network, TLS and all.
    pub received: u64,
    pub sent: u64,
}

/// The most one `read` takes before its frames are looked at.
const READ_MOST: usize = 256 * 1024;

impl Stream {
    fn new(socket: TcpStream, origin: &Origin) -> Result<Self, NetError> {
        socket.set_nodelay(true)?;
        let tls = if origin.tls {
            let name = server_name(&origin.host)?;
            Some(Box::new(
                rustls::ClientConnection::new(tls_config()?, name)
                    .map_err(|e| NetError::Tls(tls_words(&e)))?,
            ))
        } else {
            None
        };
        Ok(Stream {
            socket,
            tls,
            received: 0,
            sent: 0,
        })
    }

    pub fn fd(&self) -> BorrowedFd<'_> {
        self.socket.as_fd()
    }

    /// TLS has bytes of its own to send (its handshake, a key update).
    pub fn wants_write(&self) -> bool {
        self.tls.as_ref().is_some_and(|t| t.wants_write())
    }

    /// What has arrived, onto `into`. `Ok(false)`: the other side closed.
    pub fn read(&mut self, into: &mut Vec<u8>) -> Result<bool, NetError> {
        let from = into.len();
        let Some(tls) = &mut self.tls else {
            loop {
                into.reserve(16 * 1024);
                let room = into.capacity() - into.len();
                // Into the room itself: clearing 16 KB first costs more than all else a small frame needs.
                match rustix::io::read(&self.socket, spare_capacity(into)) {
                    Ok(0) => return Ok(false),
                    Ok(n) => {
                        self.received += n as u64;
                        if n < room || into.len() - from >= READ_MOST {
                            return Ok(true);
                        }
                    }
                    Err(rustix::io::Errno::AGAIN) => return Ok(true),
                    Err(rustix::io::Errno::INTR) => {}
                    Err(e) => return Err(io::Error::from(e).into()),
                }
            }
        };
        let mut open = true;
        loop {
            match tls.read_tls(&mut self.socket) {
                Ok(0) => open = false,
                Ok(n) => {
                    self.received += n as u64;
                    let state = tls
                        .process_new_packets()
                        .map_err(|e| NetError::Tls(tls_words(&e)))?;
                    let ready = state.plaintext_bytes_to_read();
                    if ready > 0 {
                        let at = into.len();
                        into.resize(at + ready, 0);
                        tls.reader().read_exact(&mut into[at..])?;
                    }
                    open = !state.peer_has_closed();
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e.into()),
            }
            if !open || into.len() - from >= READ_MOST {
                break;
            }
        }
        if tls.wants_write() {
            self.flush_tls()?;
        }
        Ok(open)
    }

    fn flush_tls(&mut self) -> Result<(), NetError> {
        let Some(tls) = &mut self.tls else {
            return Ok(());
        };
        while tls.wants_write() {
            match tls.write_tls(&mut self.socket) {
                Ok(n) => self.sent += n as u64,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(())
    }

    /// Sends what the socket takes of `out`, and says how much of it is off our hands.
    pub fn write(&mut self, out: &[u8]) -> Result<usize, NetError> {
        let mut done = 0;
        if self.tls.is_some() {
            loop {
                self.flush_tls()?;
                let Some(tls) = &mut self.tls else { break };
                if done == out.len() || tls.wants_write() {
                    break;
                }
                let n = tls.writer().write(&out[done..])?;
                if n == 0 {
                    break;
                }
                done += n;
            }
            return Ok(done);
        }
        while done < out.len() {
            match self.socket.write(&out[done..]) {
                Ok(n) => {
                    done += n;
                    self.sent += n as u64;
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(done)
    }

    /// Says goodbye as far as the socket takes it at once.
    pub fn close(mut self) {
        if let Some(tls) = &mut self.tls {
            tls.send_close_notify();
            let _ = self.flush_tls();
        }
    }
}

/// What ends a dial or an exchange from outside, asked at each wake. True: give up.
pub type Stop<'a> = &'a mut dyn FnMut() -> bool;

/// How far apart a name's addresses are tried, the next while the last still hasn't answered (RFC 8305).
const STAGGER: Duration = Duration::from_millis(250);

/// `None`: `stop` said to give up.
pub fn dial(
    origin: &Origin,
    wait: &Wait,
    until: Instant,
    stop: Stop<'_>,
) -> Result<Option<Stream>, NetError> {
    let Some(mut addrs) = resolve(origin, wait, until, stop)? else {
        return Ok(None);
    };
    let mut trying: Vec<OwnedFd> = Vec::new();
    let mut last = NetError::NotFound;
    let mut next_at = Instant::now();
    loop {
        if (trying.is_empty() || Instant::now() >= next_at)
            && !addrs.is_empty()
            && let Some(addr) = addrs.pop_front()
        {
            match begin(addr) {
                Ok(fd) => trying.push(fd),
                Err(e) => last = io::Error::from(e).into(),
            }
            next_at = Instant::now() + STAGGER;
            continue;
        }
        if trying.is_empty() {
            return Err(last);
        }
        // Several sockets at once only in a race of addresses: each is asked in turn, a few ms apart.
        let mut i = 0;
        while i < trying.len() {
            let step = if trying.len() == 1 {
                until.min(if addrs.is_empty() { until } else { next_at })
            } else {
                Instant::now() + Duration::from_millis(5)
            };
            let woken = wait.on(Some((trying[i].as_fd(), true)), Some(step), || false);
            if woken.waker && stop() {
                return Ok(None);
            }
            if woken.socket {
                match rustix::net::sockopt::socket_error(&trying[i]) {
                    Ok(Ok(())) => {
                        return Stream::new(TcpStream::from(trying.swap_remove(i)), origin)
                            .map(Some);
                    }
                    Ok(Err(e)) | Err(e) => {
                        last = io::Error::from(e).into();
                        trying.swap_remove(i);
                        next_at = Instant::now();
                        continue;
                    }
                }
            }
            i += 1;
        }
        if Instant::now() >= until {
            return Err(NetError::TimedOut);
        }
    }
}

fn begin(addr: SocketAddr) -> rustix::io::Result<OwnedFd> {
    use rustix::net::{AddressFamily, SocketType, connect, socket};
    let family = if addr.is_ipv4() {
        AddressFamily::INET
    } else {
        AddressFamily::INET6
    };
    let fd = socket(family, SocketType::STREAM, None)?;
    rustix::io::ioctl_fionbio(&fd, true)?;
    rustix::io::fcntl_setfd(&fd, rustix::io::FdFlags::CLOEXEC)?;
    match connect(&fd, &addr) {
        Ok(()) | Err(rustix::io::Errno::INPROGRESS) => Ok(fd),
        Err(e) => Err(e),
    }
}

/// The host's addresses. A name is looked up on a thread of its own: the system's resolver can't be given up on.
fn resolve(
    origin: &Origin,
    wait: &Wait,
    until: Instant,
    stop: Stop<'_>,
) -> Result<Option<VecDeque<SocketAddr>>, NetError> {
    let host = origin.host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Ok(Some([SocketAddr::new(ip, origin.port)].into()));
    }
    let (tx, rx) = mpsc::channel();
    let (name, port, waker) = (host.to_owned(), origin.port, wait.waker());
    std::thread::Builder::new()
        .name("link-dns".into())
        .stack_size(128 * 1024)
        .spawn(move || {
            let _ = tx.send(
                (name.as_str(), port)
                    .to_socket_addrs()
                    .map(|a| a.collect::<VecDeque<_>>()),
            );
            waker.wake();
        })
        .map_err(NetError::from)?;
    let mut found = None;
    loop {
        let woken = wait.on(None, Some(until), || {
            found = rx.try_recv().ok();
            found.is_some()
        });
        match found.take().or_else(|| rx.try_recv().ok()) {
            Some(Ok(addrs)) if !addrs.is_empty() => return Ok(Some(addrs)),
            Some(_) => return Err(NetError::NotFound),
            None if woken.waker && stop() => return Ok(None),
            None if Instant::now() >= until => return Err(NetError::TimedOut),
            None => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_certificate_names_a_host_or_an_address() {
        for (host, address) in [
            ("[fd7a:115c:a1e0::1]", true),
            ("10.0.0.1", true),
            ("devbox.test", false),
        ] {
            let name = server_name(host).expect(host);
            assert_eq!(matches!(name, ServerName::IpAddress(_)), address, "{host}");
        }
    }
}
