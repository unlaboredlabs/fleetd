//! Turns the screens' pictures into pixels on a thread of its own, so the window never waits for one. Only the newest
//! picture of a screen counts: one that comes while the last is still being read takes its place in the line.
//!
//! The pixels of a screen are one `Pixels` for as long as it shows. A new picture goes into it and the window draws
//! again; the view runs again only when a screen has its first picture or another shape.

use std::collections::BTreeMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Instant;

use link::calls::screens::{Count, Picture, Sink};
use rune::Waker;
use rune::image::{ImageLimits, Pixels, raster_rgba_contain};

use super::perf::{Meter, Now};

/// The widest a small picture is drawn, on a screen of two pixels a point.
const SMALL: u32 = 800;
/// How many screens' last pictures are kept as they came: what one shows as it is opened again.
const KEPT: usize = 24;

struct Seen {
    /// As it came, a few dozen KB: what the pixels are made from again.
    jpeg: Arc<[u8]>,
    at: u64,
}

#[derive(Default)]
struct Inner {
    /// Not read yet, at most one a screen and kind.
    line: Vec<Picture>,
    last: BTreeMap<String, Seen>,
    /// Counts pictures: the oldest of `last` goes first.
    count: u64,
    watched: Option<(String, Pixels)>,
    small: BTreeMap<String, Pixels>,
    /// Whether small ones are drawn at all now.
    wall: bool,
    /// A screen got its first picture, or another shape.
    news: bool,
    waker: Option<Waker>,
    /// Counts the watched one's pictures, while someone looks at the counts.
    meter: Option<(Instant, Meter)>,
    over: bool,
}

#[derive(Default)]
struct Shared {
    inner: Mutex<Inner>,
    more: Condvar,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn take(&self, picture: Picture) {
        let mut inner = self.lock();
        inner.count += 1;
        if picture.watched
            && let Some((since, meter)) = &mut inner.meter
        {
            meter.came(&picture.count, picture.jpeg.len(), ms(*since));
        }
        inner.queue(picture);
        drop(inner);
        self.more.notify_one();
    }

    /// The decoder's whole life.
    fn run(&self) {
        let mut inner = self.lock();
        loop {
            if inner.over {
                return;
            }
            if inner.line.is_empty() {
                inner = self.more.wait(inner).unwrap_or_else(PoisonError::into_inner);
                continue;
            }
            let picture = inner.line.remove(0);
            drop(inner);
            let began = Instant::now();
            let read = read(&picture);
            let took = ms(began);
            inner = self.lock();
            if let (true, Some((w, h, _)), Some((_, meter))) = (picture.watched, &read, &mut inner.meter) {
                meter.drew(picture.count.seq, (*w, *h), took);
            }
            let wake = read.and_then(|read| inner.show(picture, read));
            // The window may ask for something as it wakes.
            if let Some(waker) = wake {
                drop(inner);
                waker();
                inner = self.lock();
            }
        }
    }
}

fn ms(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1_000.0
}

fn read(picture: &Picture) -> Option<(u32, u32, Vec<u8>)> {
    let most = if picture.watched { u32::MAX } else { SMALL };
    raster_rgba_contain(&picture.jpeg, most, most, ImageLimits::default()).ok()
}

impl Inner {
    fn queue(&mut self, picture: Picture) {
        let same = |p: &Picture| p.watched == picture.watched && p.session == picture.session;
        match self.line.iter_mut().find(|p| same(p)) {
            Some(waiting) => *waiting = picture,
            // The one a person looks at doesn't wait for the small ones.
            None if picture.watched => self.line.insert(0, picture),
            None => self.line.push(picture),
        }
    }

    fn show(&mut self, picture: Picture, (w, h, rgba): (u32, u32, Vec<u8>)) -> Option<Waker> {
        let pixels = if picture.watched {
            self.watched.as_ref().filter(|(of, _)| *of == picture.session).map(|(_, p)| p.clone())
        } else {
            let small = self.small.entry(picture.session.clone());
            self.wall.then(|| small.or_default().clone())
        };
        let news = pixels.as_ref().is_some_and(|p| p.size() != (w, h));
        if let Some(pixels) = pixels {
            pixels.set(w, h, rgba);
        }
        self.keep(picture);
        self.news |= news;
        self.waker.clone().filter(|_| news)
    }

    fn keep(&mut self, picture: Picture) {
        let at = self.count;
        self.last.insert(
            picture.session,
            Seen {
                jpeg: picture.jpeg.into(),
                at,
            },
        );
        while self.last.len() > KEPT {
            let oldest = self.last.iter().min_by_key(|(_, s)| s.at).map(|(id, _)| id.clone());
            let Some(oldest) = oldest else { break };
            self.last.remove(&oldest);
        }
    }

    /// Reads what a screen last showed again.
    fn again(&mut self, session: &str, watched: bool) {
        if let Some(seen) = self.last.get(session) {
            self.queue(Picture {
                session: session.into(),
                watched,
                jpeg: seen.jpeg.to_vec(),
                count: Count::default(),
            });
        }
    }
}

/// The pictures on show and the thread that reads them, which starts with the first and ends with this.
#[derive(Default)]
pub struct Feed {
    shared: Arc<Shared>,
    runs: std::cell::Cell<bool>,
}

impl Feed {
    /// `waker` makes the view run again.
    pub fn wakes(&self, waker: Option<Waker>) {
        self.shared.lock().waker = waker;
    }

    /// Where the link brings pictures.
    pub fn sink(&self) -> Sink {
        self.start();
        let shared = Arc::downgrade(&self.shared);
        Sink(Arc::new(move |picture| {
            if let Some(shared) = shared.upgrade() {
                shared.take(picture);
            }
        }))
    }

    fn start(&self) {
        if self.runs.replace(true) {
            return;
        }
        let shared = self.shared.clone();
        let run = std::thread::Builder::new().name("screens".into());
        let _ = run.spawn(move || shared.run());
    }

    /// Which screen is seen large. It starts from its last picture, whichever that was.
    pub fn watch(&self, session: Option<&str>) {
        let mut inner = self.shared.lock();
        if inner.watched.as_ref().map(|(id, _)| id.as_str()) == session {
            return;
        }
        inner.line.retain(|p| !p.watched);
        inner.watched = session.map(|id| (id.into(), Pixels::new()));
        if let Some(session) = session {
            inner.again(session, true);
        }
        let waits = !inner.line.is_empty();
        drop(inner);
        if waits {
            self.start();
            self.shared.more.notify_one();
        }
    }

    /// Whether the watched one's pictures are counted: each time from the start.
    pub fn measure(&self, on: bool) {
        self.shared.lock().meter = on.then(|| (Instant::now(), Meter::default()));
    }

    /// The counts of the second that ends now.
    pub fn second(&self) -> Option<Now> {
        let mut inner = self.shared.lock();
        inner.meter.as_mut().map(|(since, meter)| meter.second(ms(*since)))
    }

    /// Whether small pictures show: their pixels go when they don't, and are made again when they do.
    pub fn wall(&self, on: bool) {
        let mut inner = self.shared.lock();
        if std::mem::replace(&mut inner.wall, on) == on {
            return;
        }
        inner.line.retain(|p| p.watched);
        inner.small.clear();
        if on {
            let all: Vec<_> = inner.last.keys().cloned().collect();
            all.iter().for_each(|id| inner.again(id, false));
        }
        drop(inner);
        self.shared.more.notify_one();
    }

    /// Whether the view has to run again.
    pub fn news(&self) -> bool {
        std::mem::take(&mut self.shared.lock().news)
    }

    /// The watched one's, once there is a picture.
    pub fn large(&self, session: &str) -> Option<Pixels> {
        let inner = self.shared.lock();
        let (_, pixels) = inner.watched.as_ref().filter(|(id, _)| id == session)?;
        (pixels.size() != (0, 0)).then(|| pixels.clone())
    }

    pub fn small(&self, session: &str) -> Option<Pixels> {
        let inner = self.shared.lock();
        let pixels = inner.small.get(session)?;
        (pixels.size() != (0, 0)).then(|| pixels.clone())
    }

    /// Reads a picture right here, for a test or a picture of the window.
    pub fn still(&self, picture: Picture) {
        if let Some(read) = read(&picture) {
            let mut inner = self.shared.lock();
            inner.count += 1;
            inner.wall |= !picture.watched;
            inner.show(picture, read);
        }
    }
}

impl Drop for Feed {
    fn drop(&mut self) {
        self.shared.lock().over = true;
        self.shared.more.notify_one();
    }
}
