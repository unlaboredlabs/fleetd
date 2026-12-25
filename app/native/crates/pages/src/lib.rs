//! A PDF's pages, drawn in a second run of the program (`fleetd-native --pages`): a file that trips the renderer ends
//! that run, never the window. It has two pipes and can open nothing: the window hands it the file and asks for pages
//! (ui: screens/files/pdf), and it is gone with either of them.
//!
//! Every number is little-endian. In: the file's length (u64), the file, then for each page wanted its index and its
//! width in pixels (two u32; no width asks for the words alone). Out: how the file opened (u32: 0, 1 for a password, 2
//! for none), the number of pages (u32) and each one's width and height (f32); then for each page asked for its index,
//! width and height in pixels (three u32), its RGBA, the number of its characters (u32), and each: which (u32) and its
//! left, top, right and bottom (f32), in widths of the page. A space, tab or line break between words has no size.

#![forbid(unsafe_code)]

use std::io::{self, BufReader, BufWriter, Read, Write};
use std::sync::mpsc::channel;

use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::page::Page;
use hayro::hayro_syntax::{DecryptionError, LoadPdfError, Pdf};
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::{PixmapSettings, RenderCache, RenderSettings, render};

mod words;

/// What this run may take of the computer's memory: past it, it ends.
const MEMORY: u64 = 1536 * 1024 * 1024;
/// The most pixels a page is drawn with, and the longest side.
const PIXELS: f32 = 24e6;
const SIDE: f32 = 8192.0;

/// The first thing `main` asks: whether this run is there to draw pages, once it has.
pub fn first() -> bool {
    if std::env::args_os()
        .nth(1)
        .is_none_or(|arg| arg != "--pages")
    {
        return false;
    }
    limit();
    // The pipes closing is how it ends, whatever it says of it.
    let _ = serve(io::stdin(), io::stdout(), || std::process::exit(0));
    true
}

/// So much memory and no more, and nothing but its pipes: it can open no file and no connection.
fn limit() {
    #[cfg(unix)]
    {
        use rustix::process::{Resource, Rlimit, setrlimit};
        #[cfg(target_os = "macos")]
        let memory = taken() + MEMORY;
        #[cfg(not(target_os = "macos"))]
        let memory = MEMORY;
        // Without them the window's own time limit stands.
        for (what, most) in [(Resource::As, memory), (Resource::Nofile, 3)] {
            let most = Rlimit {
                current: Some(most),
                maximum: Some(most),
            };
            let _ = setrlimit(what, most);
        }
    }
}

/// The address space this run has from its start: hundreds of GB on macOS, which refuses a limit below it. So it is
/// the lowest limit it takes, to the MB.
#[cfg(target_os = "macos")]
fn taken() -> u64 {
    use rustix::process::{Resource, Rlimit, getrlimit, setrlimit};
    let maximum = getrlimit(Resource::As).maximum;
    let (mut refused, mut fits) = (0, 1 << 47);
    while fits - refused > 1 << 20 {
        let half = refused + (fits - refused) / 2;
        let most = Rlimit {
            current: Some(half),
            maximum,
        };
        match setrlimit(Resource::As, most) {
            Ok(()) => fits = half,
            Err(_) => refused = half,
        }
    }
    fits
}

/// Draws what `from` asks for until it closes; `gone` hears that at once, whatever is being drawn.
pub fn serve(
    from: impl Read + Send + 'static,
    to: impl Write,
    gone: impl FnOnce() + Send + 'static,
) -> io::Result<()> {
    let mut from = BufReader::new(from);
    let mut to = BufWriter::new(to);
    let mut length = [0; 8];
    from.read_exact(&mut length)?;
    let length = u64::from_le_bytes(length);
    let mut file = Vec::new();
    from.by_ref().take(length).read_to_end(&mut file)?;
    if file.len() as u64 != length {
        return Ok(());
    }
    let (tell, asked) = channel();
    std::thread::spawn(move || {
        let mut one = [0; 8];
        while from.read_exact(&mut one).is_ok() {
            let [a, b, c, d, e, f, g, h] = one;
            let ask = (
                u32::from_le_bytes([a, b, c, d]),
                u32::from_le_bytes([e, f, g, h]),
            );
            if tell.send(ask).is_err() {
                return;
            }
        }
        gone();
    });
    let pdf = match Pdf::new(file) {
        Ok(pdf) if !pdf.pages().is_empty() => pdf,
        got => {
            let locked = matches!(
                got,
                Err(LoadPdfError::Decryption(DecryptionError::PasswordProtected))
            );
            word(&mut to, if locked { 1 } else { 2 })?;
            return to.flush();
        }
    };
    let pages = pdf.pages();
    word(&mut to, 0)?;
    word(&mut to, pages.len() as u32)?;
    for page in pages.iter() {
        let (w, h) = page.render_dimensions();
        to.write_all(&w.to_le_bytes())?;
        to.write_all(&h.to_le_bytes())?;
    }
    to.flush()?;
    let cache = RenderCache::new();
    let settings = InterpreterSettings::default();
    for (at, width) in asked {
        let Some(page) = pages.get(at as usize) else {
            return Ok(());
        };
        draw(&mut to, page, at, width, &cache, &settings)?;
        words::write(&mut to, page, &settings)?;
        to.flush()?;
    }
    Ok(())
}

fn word(to: &mut impl Write, n: u32) -> io::Result<()> {
    to.write_all(&n.to_le_bytes())
}

fn draw<'a>(
    to: &mut impl Write,
    page: &'a Page<'a>,
    at: u32,
    width: u32,
    cache: &RenderCache<'a>,
    settings: &InterpreterSettings,
) -> io::Result<()> {
    word(to, at)?;
    if width == 0 {
        word(to, 0)?;
        return word(to, 0);
    }
    let (w, h) = page.render_dimensions();
    let (w, h) = (w.max(1.0), h.max(1.0));
    let most = (PIXELS / (w * h)).sqrt().min(SIDE / w.max(h));
    let scale = (width as f32 / w).min(most);
    // The page is cut at whole pixels: a little over keeps the last one.
    let looks = PixmapSettings {
        x_scale: scale.max(1.0 / w) + 1e-4,
        y_scale: scale.max(1.0 / h) + 1e-4,
        bg_color: WHITE,
    };
    let drawn = render(page, cache, settings, &RenderSettings::default(), &looks);
    word(to, drawn.width().into())?;
    word(to, drawn.height().into())?;
    to.write_all(drawn.data_as_u8_slice())
}
