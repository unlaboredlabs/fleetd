//! The second run of the program that draws a PDF's pages (crates/pages), kept from here: it is given the file once
//! and asked for one page at a time. When it dies or takes too long, it ends: the page it was at is lost, and a new
//! run goes on with the others.

use std::io::{self, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::Arc;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant};

use rune::{Pixels, Waker};

use super::words::Words;

/// How long it may take to open the file, and for one page.
const LONGEST: Duration = Duration::from_secs(20);
/// What it may send; more is not a page.
const PAGES: u32 = 100_000;
const PIXELS: u64 = 32_000_000;
const CHARS: u32 = 1_000_000;

/// A page and its width in pixels; 0 for its words alone.
pub(super) type Wish = (u32, u32);

pub(super) enum News {
    /// Each page's height for a width of 1.
    Opened(Vec<f32>),
    Page { at: u32, wide: u32, picture: Option<Pixels>, words: Words },
    /// It couldn't be drawn.
    Lost(u32),
    /// Nothing of it can be shown; true when it takes a password.
    Shut(bool),
}

enum Word {
    /// In place of what was wished for before, the most wanted first.
    Wishes(Vec<Wish>),
    /// From the run of this number.
    Said(u32, Said),
    Close,
}

enum Said {
    Opened(Vec<f32>, ChildStdin),
    Refused(bool),
    Page(u32, Option<Pixels>, Words),
    Ended,
}

pub(super) struct Run {
    tell: Sender<Word>,
    pub news: Receiver<News>,
}

impl Drop for Run {
    fn drop(&mut self) {
        let _ = self.tell.send(Word::Close);
    }
}

/// This program, also after an update has replaced its file.
fn itself() -> PathBuf {
    if cfg!(target_os = "linux") {
        return "/proc/self/exe".into();
    }
    std::env::current_exe().unwrap_or_default()
}

impl Run {
    pub fn open(file: Arc<[u8]>, program: Option<PathBuf>, wake: Option<Waker>) -> Run {
        let (tell, words) = channel();
        let (say, news) = channel();
        let me = tell.clone();
        let say = move |one: News| {
            let _ = say.send(one);
            if let Some(wake) = &wake {
                wake();
            }
        };
        let program = program.unwrap_or_else(itself);
        std::thread::spawn(move || keep(&file, &program, &words, &me, &say));
        Run { tell, news }
    }

    pub fn wish(&self, wishes: Vec<Wish>) {
        let _ = self.tell.send(Word::Wishes(wishes));
    }
}

/// Ended with its keeper, however that ends.
struct Ends(Child);

impl Drop for Ends {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start(program: &PathBuf) -> io::Result<(Ends, ChildStdin, ChildStdout)> {
    let mut child = Command::new(program)
        .arg("--pages")
        .env_clear()
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let pipes = child.stdin.take().zip(child.stdout.take());
    let child = Ends(child);
    let (to, from) = pipes.ok_or(io::ErrorKind::BrokenPipe)?;
    Ok((child, to, from))
}

fn keep(file: &Arc<[u8]>, program: &PathBuf, words: &Receiver<Word>, me: &Sender<Word>, say: &impl Fn(News)) {
    let mut wishes: Vec<Wish> = Vec::new();
    let mut opened = false;
    for turn in 0.. {
        let Ok((child, to, from)) = start(program) else {
            return say(News::Shut(false));
        };
        let (bytes, tell) = (file.clone(), me.clone());
        std::thread::spawn(move || {
            let tell = |said| tell.send(Word::Said(turn, said)).is_ok();
            let _ = listen(&bytes, to, from, &tell);
            tell(Said::Ended);
        });
        let mut to = None;
        let mut busy: Option<Wish> = None;
        let mut until = Some(Instant::now() + LONGEST);
        loop {
            if busy.is_none()
                && !wishes.is_empty()
                && let Some(to) = &mut to
            {
                let wish = wishes.remove(0);
                // A run that is gone says so by itself.
                let _ = ask(to, wish);
                busy = Some(wish);
                until = Some(Instant::now() + LONGEST);
            }
            let word = match until {
                Some(until) => words.recv_timeout(until.saturating_duration_since(Instant::now())),
                None => words.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            match word {
                Ok(Word::Wishes(new)) => {
                    wishes = new;
                    wishes.retain(|w| busy != Some(*w));
                }
                Ok(Word::Said(of, said)) if of == turn => match said {
                    Said::Opened(pages, pipe) => {
                        (to, until) = (Some(pipe), None);
                        if !std::mem::replace(&mut opened, true) {
                            say(News::Opened(pages));
                        }
                    }
                    Said::Refused(locked) => return say(News::Shut(locked)),
                    Said::Page(at, picture, words) => {
                        until = None;
                        let wide = busy.take().map_or(0, |(_, wide)| wide);
                        say(News::Page { at, wide, picture, words });
                    }
                    Said::Ended => break,
                },
                Ok(Word::Said(..)) => {}
                Err(RecvTimeoutError::Timeout) => break,
                Ok(Word::Close) | Err(RecvTimeoutError::Disconnected) => return,
            }
        }
        drop(child);
        if !opened {
            return say(News::Shut(false));
        }
        // One that can't be opened again loses its pages one by one, so this ends.
        if let Some((at, _)) = busy.or(wishes.first().copied()) {
            wishes.retain(|w| w.0 != at);
            say(News::Lost(at));
        }
        while wishes.is_empty() {
            match words.recv() {
                Ok(Word::Wishes(new)) => wishes = new,
                Ok(Word::Said(..)) => {}
                Ok(Word::Close) | Err(_) => return,
            }
        }
    }
}

fn ask(to: &mut ChildStdin, (at, wide): Wish) -> io::Result<()> {
    let mut wish = [0; 8];
    wish[..4].copy_from_slice(&at.to_le_bytes());
    wish[4..].copy_from_slice(&wide.to_le_bytes());
    to.write_all(&wish)
}

/// Hands it the file and passes on what it says, which is only as good as the file.
fn listen(file: &[u8], mut to: ChildStdin, from: ChildStdout, tell: &impl Fn(Said) -> bool) -> io::Result<()> {
    to.write_all(&(file.len() as u64).to_le_bytes())?;
    to.write_all(file)?;
    let mut from = BufReader::new(from);
    let how = number(&mut from)?;
    if how != 0 {
        tell(Said::Refused(how == 1));
        return Ok(());
    }
    let count = number(&mut from)?;
    if count > PAGES {
        return Ok(());
    }
    let mut pages = Vec::new();
    for _ in 0..count {
        let (w, h) = (real(&mut from)?, real(&mut from)?);
        let tall = h / w;
        pages.push(if tall.is_finite() { tall.clamp(0.02, 50.0) } else { 1.0 });
    }
    tell(Said::Opened(pages, to));
    loop {
        let (at, w, h) = (number(&mut from)?, number(&mut from)?, number(&mut from)?);
        let pixels = u64::from(w) * u64::from(h);
        if pixels > PIXELS {
            return Ok(());
        }
        let mut rgba = vec![0; pixels as usize * 4];
        from.read_exact(&mut rgba)?;
        let picture = (pixels > 0).then(|| Pixels::from_rgba(w, h, rgba));
        let count = number(&mut from)?;
        if count > CHARS {
            return Ok(());
        }
        let mut all = Vec::with_capacity(count as usize);
        for _ in 0..count {
            let c = char::from_u32(number(&mut from)?).unwrap_or(char::REPLACEMENT_CHARACTER);
            all.push((c, [real(&mut from)?, real(&mut from)?, real(&mut from)?, real(&mut from)?]));
        }
        if !tell(Said::Page(at, picture, Words(all))) {
            return Ok(());
        }
    }
}

fn number(from: &mut impl Read) -> io::Result<u32> {
    let mut n = [0; 4];
    from.read_exact(&mut n)?;
    Ok(u32::from_le_bytes(n))
}

fn real(from: &mut impl Read) -> io::Result<f32> {
    number(from).map(f32::from_bits)
}
