//! The video of a recording: played as it comes from the workspace, and kept in a file when a person wants it.

use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use link::calls::screens::File;
use rune::{ByteStream, El, MediaStream, Player, PlayerState, SurfaceFit, Waker, el};

use super::tape::Gather;
use super::webm;

/// The file, which the player reads on threads of its own while it still comes.
struct Reel {
    file: File,
    total: u64,
    has: Mutex<Has>,
    more: Condvar,
}

#[derive(Default)]
struct Has {
    gather: Gather,
    /// Nothing more comes: whoever waits for it is told so.
    over: bool,
}

fn lock(of: &Mutex<Has>) -> MutexGuard<'_, Has> {
    of.lock().unwrap_or_else(PoisonError::into_inner)
}

impl ByteStream for Reel {
    fn len(&self) -> u64 {
        self.total
    }

    fn mime(&self) -> &str {
        if self.file == File::Mp4 { "video/mp4" } else { "video/webm" }
    }

    fn ext(&self) -> &str {
        ext(&self.file)
    }

    fn read_at(&self, offset: u64, to: &mut [u8]) -> std::io::Result<usize> {
        if offset >= self.total || to.is_empty() {
            return Ok(0);
        }
        let at = offset as usize;
        let mut has = lock(&self.has);
        while has.gather.bytes.len() <= at {
            if has.over {
                return Err(std::io::ErrorKind::UnexpectedEof.into());
            }
            has = self.more.wait(has).unwrap_or_else(PoisonError::into_inner);
        }
        let here = &has.gather.bytes[at..];
        let n = here.len().min(to.len());
        to[..n].copy_from_slice(&here[..n]);
        Ok(n)
    }
}

fn ext(file: &File) -> &'static str {
    if *file == File::Mp4 { "mp4" } else { "webm" }
}

pub(super) struct Film {
    pub file: File,
    waker: Option<Waker>,
    /// The file as it comes, where the player is given another one made of it: macOS plays no WebM.
    raw: Option<Gather>,
    /// Once its first piece says how long it is.
    on: Option<(Arc<Reel>, Player)>,
    /// A frame further or back was asked for, and isn't here yet.
    steps: bool,
    /// It was started, so a seek goes on playing.
    pub plays: bool,
}

impl Drop for Film {
    fn drop(&mut self) {
        self.over();
    }
}

impl Film {
    pub fn new(file: File, waker: Option<Waker>) -> Film {
        let raw = (cfg!(target_os = "macos") && file == File::Video).then(Gather::default);
        Film {
            file,
            waker,
            raw,
            on: None,
            steps: false,
            plays: false,
        }
    }

    pub fn add(&mut self, at: u64, total: u64, bytes: Vec<u8>) {
        let Some(raw) = &mut self.raw else {
            return self.feed(self.file.clone(), at, total, bytes);
        };
        raw.add(at, total, bytes);
        if let Some(mp4) = raw.whole().then(|| webm::repack(&raw.bytes)).flatten() {
            self.raw = None;
            self.feed(File::Mp4, 0, mp4.len() as u64, mp4);
        }
    }

    fn feed(&mut self, file: File, at: u64, total: u64, bytes: Vec<u8>) {
        let waker = &self.waker;
        let (reel, _) = self.on.get_or_insert_with(|| {
            let reel = Arc::new(Reel {
                file,
                total,
                has: Mutex::default(),
                more: Condvar::new(),
            });
            let player = Player::video_only(MediaStream::new(reel.clone()));
            if let Some(waker) = waker {
                player.set_waker(waker.clone());
            }
            player.preload();
            (reel, player)
        });
        let mut has = lock(&reel.has);
        has.gather.add(at, total, bytes);
        has.over = has.gather.whole();
        drop(has);
        reel.more.notify_all();
    }

    /// No more of it comes: what is here plays, and whoever waits for the rest stops.
    pub fn over(&self) {
        if let Some((reel, _)) = &self.on {
            lock(&reel.has).over = true;
            reel.more.notify_all();
        }
    }

    /// More comes after all.
    pub fn again(&mut self) {
        // A player that was told of an end doesn't ask again: a new one does, for a file from its start.
        self.over();
        let mut film = Film::new(self.file.clone(), self.waker.clone());
        film.plays = self.plays;
        *self = film;
    }

    /// Some of it is here.
    pub fn begun(&self) -> bool {
        self.on.is_some()
    }

    /// How much of it is here, while not all is.
    pub fn loaded(&self) -> Option<f64> {
        let part = |of: &Gather| (!of.whole()).then(|| of.bytes.len() as f64 / of.total.unwrap_or(1).max(1) as f64);
        match (&self.on, &self.raw) {
            (Some((reel, _)), _) => part(&lock(&reel.has).gather),
            (None, Some(raw)) => part(raw),
            (None, None) => Some(0.0),
        }
    }

    /// The whole of it and what kind of file it is, once it is here.
    pub fn whole(&self) -> Option<(Vec<u8>, &'static str)> {
        let bytes = |of: &Gather| of.whole().then(|| of.bytes.clone());
        match (&self.on, &self.raw) {
            (Some((reel, _)), _) => Some((bytes(&lock(&reel.has).gather)?, ext(&reel.file))),
            (None, raw) => Some((bytes(raw.as_ref()?)?, ext(&self.file))),
        }
    }

    fn player(&self) -> Option<&Player> {
        self.on.as_ref().map(|(_, player)| player)
    }

    /// Why this computer can't play it.
    pub fn failed(&self) -> Option<&'static str> {
        // All of it came, and no other could be made of it.
        if self.raw.as_ref().is_some_and(Gather::whole) {
            return Some(plain("", &self.file));
        }
        match self.player()?.state() {
            PlayerState::Failed(why) => Some(plain(&why, &self.file)),
            _ => None,
        }
    }

    pub fn size(&self) -> Option<(u32, u32)> {
        self.player()?.natural_size()
    }

    pub fn view(&self, (w, h): (f32, f32)) -> Option<El> {
        let frame = el().size(w, h);
        self.player().map(|player| frame.video(player, SurfaceFit::Fit))
    }

    pub fn play(&mut self, on: bool) {
        self.plays = on;
        match self.player() {
            Some(player) if on => player.play(),
            Some(player) => player.pause(),
            None => {}
        }
    }

    /// To the very picture. While one is on its way, only the last asked for is kept.
    pub fn seek(&mut self, ms: f64) {
        self.steps = false;
        if let Some(player) = self.player() {
            player.seek(ms / 1000.0);
        }
    }

    pub fn rate(&self, speed: f32) {
        if let Some(player) = self.player() {
            player.set_rate(speed);
        }
    }

    pub fn step(&mut self, frames: i32) {
        self.play(false);
        if let Some(player) = self.player() {
            player.step(frames);
            self.steps = true;
        }
    }

    /// Where it has come to by itself, in ms, and whether it is at its end; none while a person says where.
    pub fn moved(&mut self) -> Option<(f64, bool)> {
        let player = self.player()?;
        if player.is_seeking() || !(self.plays || self.steps) {
            return None;
        }
        let steps = self.steps;
        let ended = player.state() == PlayerState::Ended;
        let at = if steps { player.presented_time().unwrap_or(player.time()) } else { player.time() };
        self.steps = false;
        self.plays &= !ended;
        Some((at * 1000.0, ended))
    }

    /// How soon it is to be looked at again.
    pub fn soon(&self, beat: Duration) -> Option<Duration> {
        if self.steps { Some(Duration::from_millis(16)) } else { self.plays.then_some(beat) }
    }
}

/// What a player says, for a person.
fn plain(why: &str, file: &File) -> &'static str {
    if cfg!(target_os = "linux") {
        let lacks = ["missing GStreamer codec plugin", "missing a plug-in", "is not installed"];
        if lacks.iter().any(|l| why.contains(l)) {
            return if *file == File::Mp4 {
                "Its video is H.264, which GStreamer on this computer can’t read yet. Install GStreamer’s bad and libav plugins, then start fleetd again."
            } else {
                "Its video is VP9, which GStreamer on this computer can’t read yet. Install GStreamer’s good plugins, then start fleetd again."
            };
        }
        if why.contains("GStreamer") {
            return "Its video plays with GStreamer, which this computer doesn’t have. Install GStreamer 1.0 with its base, good, bad and libav plugins, then start fleetd again.";
        }
    }
    if cfg!(target_os = "macos") && *file == File::Video {
        return "macOS can’t play this kind of video (WebM). Save it to watch it in another app.";
    }
    "This app can’t play its video. Save it to watch it in another app."
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reel() -> Arc<Reel> {
        Arc::new(Reel {
            file: File::Mp4,
            total: 6,
            has: Mutex::default(),
            more: Condvar::new(),
        })
    }

    #[test]
    fn a_read_waits_for_its_piece_and_gives_what_is_here() {
        let reel = reel();
        let other = reel.clone();
        let read = std::thread::spawn(move || {
            let mut to = [0; 8];
            (other.read_at(3, &mut to).unwrap(), to)
        });
        for (at, bytes) in [(4, vec![5, 6]), (0, vec![1, 2, 3, 4])] {
            lock(&reel.has).gather.add(at, 6, bytes);
            reel.more.notify_all();
        }
        let (n, to) = read.join().unwrap();
        assert!((1..=3).contains(&n));
        assert_eq!(to[..n], [4, 5, 6][..n]);
        assert_eq!(reel.read_at(6, &mut [0; 2]).unwrap(), 0);
    }

    #[test]
    fn a_read_ends_when_nothing_more_comes() {
        let mut film = Film::new(File::Mp4, None);
        film.add(0, 6, vec![1, 2]);
        let reel = film.on.as_ref().unwrap().0.clone();
        let read = std::thread::spawn(move || reel.read_at(3, &mut [0; 2]).map_err(|e| e.kind()));
        assert_eq!(film.loaded(), Some(2.0 / 6.0));
        assert!(film.whole().is_none());
        drop(film);
        assert_eq!(read.join().unwrap(), Err(std::io::ErrorKind::UnexpectedEof));
    }

    #[test]
    fn where_no_webm_plays_it_becomes_an_mp4_once_all_of_it_is_here() {
        let web = webm::tests::webm(b"V_VP9", false);
        let film = |web: &[u8]| {
            let mut film = Film::new(File::Video, None);
            film.raw = Some(Gather::default());
            let half = web.len() / 2;
            film.add(0, web.len() as u64, web[..half].to_vec());
            assert!(!film.begun() && film.loaded().is_some_and(|part| part > 0.4) && film.failed().is_none());
            film.add(half as u64, web.len() as u64, web[half..].to_vec());
            film
        };
        let good = film(&web);
        assert!(good.begun() && good.loaded().is_none());
        assert_eq!(good.whole(), Some((webm::repack(&web).unwrap(), "mp4")));
        // One it can't read is still there to be saved, as it came.
        let other = webm::tests::webm(b"V_VP8", false);
        let bad = film(&other);
        assert!(!bad.begun() && bad.failed().is_some());
        assert_eq!(bad.whole(), Some((other, "webm")));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_missing_player_is_said_with_what_helps() {
        let none = "GStreamer runtime library libgstreamer-1.0.so.0 is unavailable (install GStreamer 1.0 …)";
        assert!(plain(none, &File::Video).contains("which this computer doesn’t have"));
        let codec = "Your installation lacks a plug-in (missing GStreamer codec plugin; install …)";
        for codec in [codec, "Your GStreamer installation is missing a plug-in."] {
            assert!(plain(codec, &File::Mp4).contains("bad and libav plugins"));
            assert!(plain(codec, &File::Video).contains("good plugins"));
        }
        assert!(plain("broken file", &File::Mp4).contains("Save it"));
    }
}
