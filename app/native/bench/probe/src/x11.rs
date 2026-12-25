use std::{
    collections::HashSet,
    error::Error,
    fs,
    process::{Child, Command, Stdio},
    thread::sleep,
    time::{Duration, Instant},
};

use x11rb::{
    connection::Connection,
    protocol::{
        Event,
        damage::{ConnectionExt as _, ReportLevel},
        xproto::{
            ChangeWindowAttributesAux, ConnectionExt as _, EventMask, ImageFormat, InputFocus,
            Window,
        },
        xtest::ConnectionExt as _,
    },
    rust_connection::RustConnection,
};

type Res<T> = Result<T, Box<dyn Error>>;

/// Part of the window: x, y, width, height.
#[derive(Clone, Copy)]
struct Area(i16, i16, u16, u16);

struct Win {
    x: RustConnection,
    root: Window,
    id: Window,
    at: (i16, i16),
    size: (u16, u16),
}

struct Kill(Child);

impl Drop for Kill {
    fn drop(&mut self) {
        // The whole group: Electron's helpers outlive a killed parent.
        Command::new("kill")
            .args(["-9", "--", &format!("-{}", self.0.id())])
            .status()
            .ok();
        self.0.wait().ok();
    }
}

/// What shows through a window that hasn't drawn yet.
const UNPAINTED: u32 = 0x00ff_00ff;
/// Its key's name in X.
const CONTROL: u32 = 0xffe3;
/// What the server itself fills Rune's new window with, before the program has drawn.
const UNTOUCHED: u32 = 0;

pub fn main() -> Res<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cut = args
        .iter()
        .position(|a| a == "--")
        .ok_or("no program: probe <parts> -- <program>")?;
    let (parts, program) = (&args[..cut], &args[cut + 1..]);
    let has = |part: &str| parts.iter().any(|p| p == part);

    let (x, screen) = x11rb::connect(None)?;
    let root = x.setup().roots[screen].root;
    x.damage_query_version(1, 1)?.reply()?;
    x.change_window_attributes(
        root,
        &ChangeWindowAttributesAux::new().event_mask(EventMask::SUBSTRUCTURE_NOTIFY),
    )?
    .check()?;

    // Under a new window the server shows what was there before: one colour, so that isn't taken for a first picture.
    x.change_window_attributes(
        root,
        &ChangeWindowAttributesAux::new().background_pixel(UNPAINTED),
    )?
    .check()?;
    x.clear_area(false, root, 0, 0, 0, 0)?.check()?;

    let t0 = Instant::now();
    let mut command = Command::new(program.first().ok_or("no program after --")?);
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let mut child = Kill(
        command
            .args(&program[1..])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()?,
    );
    let pid = child.0.id();

    let id = loop {
        match x.poll_for_event()? {
            Some(Event::MapNotify(e))
                if x.get_geometry(e.window)?
                    .reply()
                    .is_ok_and(|g| g.width > 400 && g.height > 300) =>
            {
                break e.window;
            }
            Some(_) => {}
            None if t0.elapsed() > Duration::from_secs(60) => {
                return Err("no window in 60 s".into());
            }
            None => {
                if let Some(end) = child.0.try_wait()? {
                    return Err(format!("the program ended before its window: {end}").into());
                }
                sleep(Duration::from_micros(200));
            }
        }
    };
    let damage = x.generate_id()?;
    x.damage_create(damage, id, ReportLevel::RAW_RECTANGLES)?;
    x.flush()?;
    let window_ms = ms(t0.elapsed());
    let g = x.get_geometry(id)?.reply()?;
    let mut w = Win {
        x,
        root,
        id,
        at: (g.x, g.y),
        size: (g.width, g.height),
    };

    // Every picture until it has stood still for 2 s, once there is one: a first start on a GPU drawn by the processor
    // can take longer than that. The chat is the window right of the list, above the box.
    let mut seen: Vec<(f64, Vec<u8>)> = Vec::new();
    // An empty window's one colour is its first picture too; a window that shows more counts from there.
    let (mut painted, mut first) = (None, None);
    let mut last = Instant::now();
    let chat = w.chat();
    let clicks = parts.iter().filter(|p| p.starts_with("click:")).count();
    // Pictures of a window that never stands still would go on past the seconds to watch.
    let until = parts
        .iter()
        .find_map(|p| p.strip_prefix("watch:")?.split(':').next()?.parse().ok())
        .map(|from: f64| Duration::from_secs_f64((from - 0.5 - 1.5 * clicks as f64).max(0.0)))
        // Nor does one whose agents are at work.
        .or(parts
            .iter()
            .any(|p| p.starts_with("scroll:") || p.starts_with("beside:"))
            .then_some(Duration::from_secs(6)));
    loop {
        let changed = seen.is_empty() || w.changed(Duration::from_millis(1))?;
        let blank = first.or(painted).is_none() && t0.elapsed() < Duration::from_secs(30);
        let still = last.elapsed() >= Duration::from_secs(2)
            || until.is_some_and(|until| t0.elapsed() >= until);
        if changed && (blank || !still) && seen.len() < 400 {
            let at = ms(t0.elapsed());
            let picture = w.picture(chat)?;
            if first.is_none() {
                let whole = w.picture(Area(0, 0, w.size.0, w.size.1))?;
                if !one_colour(&whole) {
                    first = Some(at);
                } else if ![UNPAINTED, UNTOUCHED]
                    .iter()
                    .any(|c| picture[..3] == c.to_le_bytes()[..3])
                {
                    painted = painted.or(Some(at));
                }
            }
            if seen
                .last()
                .is_none_or(|(_, before)| differ(before, &picture) > 0)
            {
                seen.push((at, picture));
                last = Instant::now();
            }
        } else if still && !blank {
            break;
        }
    }
    let settled = seen.last().map(|(_, p)| p.clone()).unwrap_or_default();
    // A caret or a dot may differ; a line of text may not.
    let shown = seen
        .iter()
        .find(|(_, p)| differ(p, &settled) < 100)
        .map(|(at, _)| *at);
    let mut out = vec![format!(
        "\"width\":{},\"height\":{},\"windowMs\":{window_ms:.1}",
        w.size.0, w.size.1
    )];
    if has("start") {
        out.push(format!(
            "\"firstMs\":{:.1},\"chatMs\":{:.1}",
            first.or(painted).ok_or("the window was never painted")?,
            shown.ok_or("no chat")?
        ));
    }
    for part in parts {
        if let Some(at) = part.strip_prefix("click:") {
            w.point(spot(at)?)?;
            w.press(4, 5, 1)?;
            sleep(Duration::from_secs(1));
        } else if let Some(part) = part.strip_prefix("open:") {
            let (press, name) = part.split_once(':').ok_or("open:<press>:<name>")?;
            out.push(w.open(pid, press, name)?);
        } else if let Some(part) = part.strip_prefix("beside:") {
            let (at, name) = part.split_once(':').ok_or("beside:<x>,<y>:<name>")?;
            let (name, moves) = match name.split_once(':') {
                Some((name, moves)) => (name, moves.parse()?),
                None => (name, MOVES),
            };
            out.push(w.beside(pid, at, name, moves)?);
        } else if let Some(part) = part.strip_prefix("turn:") {
            let (name, each) = part.split_once(':').unwrap_or((part, "30"));
            let each: usize = each.parse()?;
            w.point(chat)?;
            let (before, took) = (cpu_ms(pid)?, Duration::from_secs(4));
            let drawn = w.pictures(took, |w, i| w.press(4, 5, [5, 4][i / each % 2]))?;
            out.push(frames(name, &drawn, took, cpu_ms(pid)? - before));
        } else if let Some(part) = part.strip_prefix("drag:") {
            let (at, name) = part.split_once(':').ok_or("drag:<x>,<y>:<name>")?;
            let Area(x, y, ..) = spot(at)?;
            w.point(Area(x, y, 0, 0))?;
            let (before, took) = (cpu_ms(pid)?, Duration::from_secs(4));
            w.x.xtest_fake_input(4, 1, 0, w.root, 0, 0, 0)?;
            let drawn = w.pictures(took, |w, i| {
                // Out to the left and back, a second and a bit each way.
                let far = 150 - (i as i32 * 2 % 300 - 150).abs();
                let x = w.at.0 + x - far as i16;
                w.x.xtest_fake_input(6, 0, 0, w.root, x, w.at.1 + y, 0)?;
                Ok(w.x.flush()?)
            })?;
            w.x.xtest_fake_input(5, 1, 0, w.root, 0, 0, 0)?;
            w.x.flush()?;
            out.push(frames(name, &drawn, took, cpu_ms(pid)? - before));
        } else if let Some(part) = part.strip_prefix("over:") {
            let (y, name) = part.split_once(':').ok_or("over:<y>:<name>")?;
            let y: i16 = y.parse()?;
            w.point(Area(chat.0, y, 0, 0))?;
            let (before, took) = (cpu_ms(pid)?, Duration::from_secs(4));
            let drawn = w.pictures(took, |w, i| {
                let x = chat.0 + (i * 7 % chat.2 as usize) as i16;
                w.x.xtest_fake_input(6, 0, 0, w.root, w.at.0 + x, w.at.1 + y, 0)?;
                Ok(w.x.flush()?)
            })?;
            out.push(frames(name, &drawn, took, cpu_ms(pid)? - before));
        }
    }
    if has("end") {
        w.point(chat)?;
        for _ in 0..40 {
            w.press(4, 5, 5)?;
            sleep(Duration::from_millis(16));
        }
    }
    if has("rest") {
        sleep(Duration::from_secs(10));
        while w.changed(Duration::ZERO)? {}
        let (before, wakes) = (cpu_ms(pid)?, wakes(pid));
        let drawn = w.pictures(Duration::from_secs(10), |_, _| Ok(()))?;
        let (pss, rss) = memory(pid);
        out.push(format!(
            "\"pssMb\":{pss:.1},\"rssMb\":{rss:.1},\"restCpuMs\":{:.0},\"restWakes\":{},\"restFrames\":{},\"processes\":{},\"threads\":{}",
            cpu_ms(pid)? - before, self::wakes(pid) - wakes, drawn.len(), tree(pid).len(), threads(pid).len(),
        ));
    }
    if has("keys") {
        let waits = w.keys()?;
        out.push(format!(
            "\"keyP50Ms\":{:.1},\"keyP95Ms\":{:.1},\"keyMaxMs\":{:.1}",
            at(&waits, 0.5),
            at(&waits, 0.95),
            at(&waits, 1.0)
        ));
    }
    if let Some(part) = parts.iter().find_map(|p| p.strip_prefix("search:")) {
        const HOW: &str = "search:<letter>:<words>:<x>,<y>,<w>,<h>";
        let [letter, words, area] = part.split(':').collect::<Vec<_>>()[..] else {
            return Err(HOW.into());
        };
        let letter = *letter.as_bytes().first().ok_or(HOW)?;
        let area: Vec<u16> = area.split(',').map(str::parse).collect::<Result<_, _>>()?;
        let [x, y, wide, high] = area[..] else {
            return Err(HOW.into());
        };
        let area = Area(x as i16, y as i16, wide, high);
        let (shows, open, first, stand) = w
            .search(letter, words.as_bytes(), area)
            .inspect_err(|_| drop(w.shot()))?;
        out.push(format!(
            "\"showsMs\":{shows:.1},\"openMs\":{open:.1},\"typedP50Ms\":{:.1},\"typedP95Ms\":{:.1},\"foundP50Ms\":{:.1},\"foundP95Ms\":{:.1},\"foundMaxMs\":{:.1}",
            at(&first, 0.5),
            at(&first, 0.95),
            at(&stand, 0.5),
            at(&stand, 0.95),
            at(&stand, 1.0)
        ));
    }
    if has("scroll") {
        w.point(chat)?;
        let before = cpu_ms(pid)?;
        let took = Duration::from_secs(4);
        let drawn = w.pictures(took, |w, _| w.press(4, 5, 4))?;
        out.push(frames("scroll", &drawn, took, cpu_ms(pid)? - before));
    }
    for part in parts.iter().filter_map(|p| p.strip_prefix("scroll:")) {
        let (at, long) = part.split_once(':').unwrap_or((part, "4"));
        let (x, y) = at.split_once(',').ok_or("scroll:<x>,<y>:<for s>")?;
        w.point(Area(x.parse()?, y.parse()?, 0, 0))?;
        let (before, took) = (cpu_ms(pid)?, Duration::from_secs_f64(long.parse()?));
        let drawn = w.pictures(took, |w, _| w.press(4, 5, 5))?;
        out.push(frames("list", &drawn, took, cpu_ms(pid)? - before));
        out.push(format!("\"listPssMb\":{:.1}", memory(pid).0));
    }
    if has("down") {
        let before = cpu_ms(pid)?;
        let took = Duration::from_secs(4);
        let drawn = w.pictures(took, |w, _| w.press(4, 5, 5))?;
        out.push(frames("down", &drawn, took, cpu_ms(pid)? - before));
    }
    let wheels = parts.iter().filter_map(|p| {
        let down = p.strip_prefix("wheel:").map(|part| (part, 5));
        down.or_else(|| p.strip_prefix("up:").map(|part| (part, 4)))
    });
    for (part, turn) in wheels {
        let (at, name) = part.split_once(':').ok_or("wheel:<x>,<y>:<name>")?;
        w.point(spot(at)?)?;
        let before = cpu_ms(pid)?;
        let took = Duration::from_secs(4);
        let drawn = w.pictures(took, |w, _| w.press(4, 5, turn))?;
        out.push(frames(name, &drawn, took, cpu_ms(pid)? - before));
    }
    for part in parts.iter().filter_map(|p| p.strip_prefix("watch:")) {
        let (from, long) = part
            .split_once(':')
            .ok_or("watch:<from s>:<for s>:<name>")?;
        let (long, name) = long.split_once(':').unwrap_or((long, "watch"));
        let from = Duration::from_secs_f64(from.parse()?);
        if t0.elapsed() > from + Duration::from_millis(500) {
            return Err("the seconds to watch had begun already".into());
        }
        sleep(from.saturating_sub(t0.elapsed()));
        while w.changed(Duration::ZERO)? {}
        let (before, took) = (cpu_ms(pid)?, Duration::from_secs_f64(long.parse()?));
        let drawn = w.pictures(took, |_, _| Ok(()))?;
        out.push(frames(name, &drawn, took, cpu_ms(pid)? - before));
    }
    w.shot()?;
    println!("{{{}}}", out.join(","));
    Ok(())
}

/// More pixels than the small signs of agents at work, a caret and a clock change between two pictures.
const MOVES: usize = 1500;

impl Win {
    /// Keeps the window's picture where `BENCH_SHOT` says.
    fn shot(&self) -> Res<()> {
        let Some(file) = std::env::var_os("BENCH_SHOT") else {
            return Ok(());
        };
        let (w, h) = self.size;
        let mut ppm = format!("P6 {w} {h} 255\n").into_bytes();
        ppm.extend(pixels(&self.picture(Area(0, 0, w, h))?).flat_map(|p| [p[2], p[1], p[0]]));
        Ok(fs::write(file, ppm)?)
    }

    /// Right of the list and above the box to write in, in both apps.
    fn chat(&self) -> Area {
        let (w, h) = self.size;
        Area((w * 3 / 10) as i16, (h / 8) as i16, w * 6 / 10, h * 5 / 8)
    }

    /// Whether the server drew into the window, waiting up to `wait` for it.
    fn changed(&self, wait: Duration) -> Res<bool> {
        let from = Instant::now();
        loop {
            match self.x.poll_for_event()? {
                Some(Event::DamageNotify(_)) => return Ok(true),
                Some(_) => {}
                None if from.elapsed() >= wait => return Ok(false),
                None => sleep(Duration::from_micros(50)),
            }
        }
    }

    fn picture(&self, Area(x, y, w, h): Area) -> Res<Vec<u8>> {
        Ok(self
            .x
            .get_image(ImageFormat::Z_PIXMAP, self.id, x, y, w, h, !0)?
            .reply()?
            .data)
    }

    /// When each picture was drawn over `took`; `act` runs every 16 ms. Draws under 2 ms apart are parts of one picture.
    fn pictures(
        &self,
        took: Duration,
        mut act: impl FnMut(&Self, usize) -> Res<()>,
    ) -> Res<Vec<f64>> {
        let from = Instant::now();
        let (mut drawn, mut acts, mut latest) = (Vec::<f64>::new(), 0, f64::MIN);
        while from.elapsed() < took {
            if from.elapsed() >= Duration::from_millis(16) * acts as u32 {
                act(self, acts)?;
                acts += 1;
            }
            if self.changed(Duration::from_micros(200))? {
                let now = ms(from.elapsed());
                if now - latest > 2.0 {
                    drawn.push(now);
                }
                latest = now;
            }
        }
        Ok(drawn)
    }

    /// Presses and lets go: a key (2, 3) or a pointer button (4, 5) by the X protocol's event numbers.
    fn press(&self, down: u8, up: u8, code: u8) -> Res<()> {
        self.x.xtest_fake_input(down, code, 0, self.root, 0, 0, 0)?;
        self.x.xtest_fake_input(up, code, 0, self.root, 0, 0, 0)?;
        Ok(self.x.flush()?)
    }

    fn point(&self, Area(x, y, w, h): Area) -> Res<()> {
        let (x, y) = (
            self.at.0 + x + (w / 2) as i16,
            self.at.1 + y + (h / 2) as i16,
        );
        self.x.xtest_fake_input(6, 0, 0, self.root, x, y, 0)?;
        self.x.flush()?;
        sleep(Duration::from_millis(200));
        Ok(())
    }

    /// The key that writes a letter or is one of the others, by the X protocol's number for it.
    fn keyboard(&self) -> Res<impl Fn(u32) -> Option<u8> + use<>> {
        let map = self.x.get_keyboard_mapping(8, 248)?.reply()?;
        Ok(move |sym| {
            map.keysyms
                .chunks(map.keysyms_per_keycode as usize)
                .position(|k| k[0] == sym)
                .map(|i| i as u8 + 8)
        })
    }

    /// Presses a key and, for as long, notes when the picture there first changed and when it last did: a caret that
    /// blinks is no change, and what moves elsewhere in the window isn't seen.
    fn follow(&self, key: u8, there: Area, long: Duration) -> Res<(Option<f64>, f64)> {
        while self.changed(Duration::ZERO)? {}
        let mut before = self.picture(there)?;
        let from = Instant::now();
        self.press(2, 3, key)?;
        let (mut first, mut last) = (None, 0.0);
        while from.elapsed() < long {
            if self.changed(Duration::from_millis(1))? {
                let now = ms(from.elapsed());
                let picture = self.picture(there)?;
                if columns(&before, &picture, there.2 as usize) >= 5 {
                    first = first.or(Some(now));
                    last = now;
                    before = picture;
                }
            }
        }
        Ok((first, last))
    }

    /// Opens a search with Ctrl and this letter, and types the words with 400 ms after each letter, four times over:
    /// how long until it shows and until it stands, and from each press to its letter and to the last change of what was found.
    fn search(&self, open: u8, words: &[u8], area: Area) -> Res<(f64, f64, Vec<f64>, Vec<f64>)> {
        const ESCAPE: u32 = 0xff1b;
        self.x
            .set_input_focus(InputFocus::PARENT, self.id, x11rb::CURRENT_TIME)?;
        let key = self.keyboard()?;
        let code = |sym: u32| key(sym).ok_or("no such key");
        let [mut shows, mut opened, mut first, mut stand] = [const { Vec::new() }; 4];
        for round in 0..5 {
            self.x
                .xtest_fake_input(2, code(CONTROL)?, 0, self.root, 0, 0, 0)?;
            let open = self.follow(code(u32::from(open))?, area, Duration::from_secs(1))?;
            self.x
                .xtest_fake_input(3, code(CONTROL)?, 0, self.root, 0, 0, 0)?;
            self.x.flush()?;
            shows.push(open.0.ok_or("the search never showed")?);
            opened.push(open.1);
            for letter in words {
                let (at, last) =
                    self.follow(code(u32::from(*letter))?, area, Duration::from_millis(400))?;
                // The first round warms it up.
                if round > 0 {
                    first
                        .push(at.ok_or("a letter never showed: is the word free of narrow ones?")?);
                    stand.push(last);
                }
            }
            if round < 4 {
                self.press(2, 3, code(ESCAPE)?)?;
                sleep(Duration::from_millis(400));
                self.press(2, 3, code(ESCAPE)?)?;
                sleep(Duration::from_millis(400));
            }
        }
        for all in [&mut shows, &mut opened, &mut first, &mut stand] {
            all.sort_by(f64::total_cmp);
        }
        Ok((at(&shows, 0.5), at(&opened, 0.5), first, stand))
    }

    /// Presses `<x>,<y>`, `ctrl+<letter>` or a letter alone, and says when something moved and when the page stood as it stays: ms from
    /// the press, the processor time until then, and the pictures on the way.
    fn open(&self, pid: u32, press: &str, name: &str) -> Res<String> {
        let page = self.chat();
        let codes = if press.contains(',') {
            self.point(spot(press)?)?;
            None
        } else {
            self.focus()?;
            let key = self.keyboard()?;
            let letter = press.bytes().last().ok_or("no such key")?;
            let ctrl = match press.starts_with("ctrl+") {
                true => Some(key(CONTROL).ok_or("no Ctrl key")?),
                false => None,
            };
            Some((ctrl, key(u32::from(letter)).ok_or("no such key")?))
        };
        // The list's own signs may move all the time, so only the page has to stand still.
        let mut last = self.picture(page)?;
        for _ in 0..20 {
            sleep(Duration::from_millis(300));
            let before = std::mem::replace(&mut last, self.picture(page)?);
            if differ(&before, &last) == 0 {
                break;
            }
        }
        while self.changed(Duration::ZERO)? {}
        let (from, before) = (Instant::now(), cpu_ms(pid)?);
        if let Some((ctrl, key)) = codes {
            if let Some(ctrl) = ctrl {
                self.x.xtest_fake_input(2, ctrl, 0, self.root, 0, 0, 0)?;
            }
            self.press(2, 3, key)?;
            if let Some(ctrl) = ctrl {
                self.x.xtest_fake_input(3, ctrl, 0, self.root, 0, 0, 0)?;
            }
            self.x.flush()?;
        } else {
            self.press(4, 5, 1)?;
        }
        let mut seen: Vec<(f64, f64, Vec<u8>)> = Vec::new();
        let mut moved = Instant::now();
        while moved.elapsed() < Duration::from_millis(1500)
            && from.elapsed() < Duration::from_secs(20)
        {
            if !self.changed(Duration::from_millis(1))? {
                continue;
            }
            let (at, cpu) = (ms(from.elapsed()), cpu_ms(pid)?);
            let picture = self.picture(page)?;
            if differ(&last, &picture) > 0 {
                last.clone_from(&picture);
                seen.push((at, cpu - before, picture));
                moved = Instant::now();
            }
        }
        let (first, _, _) = seen.first().ok_or("the press changed nothing")?;
        let settled = seen.iter().find(|(.., p)| differ(p, &last) < 100);
        let (at, cpu, _) = settled.ok_or("it never stood still")?;
        Ok(format!(
            "\"{name}FirstMs\":{first:.1},\"{name}Ms\":{at:.1},\"{name}CpuMs\":{cpu:.0},\"{name}Pictures\":{}",
            seen.len()
        ))
    }

    /// Presses a spot beside the chat, where the signs of agents at work never stand still: ms until the whole window
    /// shows what it settles on, but for such signs, and the processor time of that and the seconds after it.
    fn beside(&self, pid: u32, press: &str, name: &str, moves: usize) -> Res<String> {
        self.point(spot(press)?)?;
        let whole = Area(0, 0, self.size.0, self.size.1);
        let from = Instant::now();
        while from.elapsed() < Duration::from_secs(2) && self.changed(Duration::from_millis(300))? {
        }
        let (before, cpu) = (self.picture(whole)?, cpu_ms(pid)?);
        let from = Instant::now();
        self.press(4, 5, 1)?;
        let mut seen = vec![(0.0, before)];
        let mut last = Instant::now();
        while last.elapsed() < Duration::from_secs(4) && from.elapsed() < Duration::from_secs(60) {
            if !self.changed(Duration::from_millis(1))? {
                continue;
            }
            let (at, picture) = (ms(from.elapsed()), self.picture(whole)?);
            if differ(&seen[seen.len() - 1].1, &picture) > moves {
                seen.push((at, picture));
                last = Instant::now();
                // Only the first and the latest are looked at again.
                if seen.len() > 60 {
                    seen.remove(1);
                }
            }
        }
        let end = seen[seen.len() - 1].1.clone();
        let shown = seen.iter().find(|(_, p)| differ(p, &end) <= moves);
        Ok(format!(
            "\"{name}Ms\":{:.0},\"{name}CpuMs\":{:.0}",
            shown.map_or(0.0, |(at, _)| *at),
            cpu_ms(pid)? - cpu
        ))
    }

    /// No window manager runs, so nobody else gives the window the keyboard.
    fn focus(&self) -> Res<()> {
        let (to, now) = (InputFocus::PARENT, x11rb::CURRENT_TIME);
        Ok(self.x.set_input_focus(to, self.id, now)?.check()?)
    }

    fn keys(&mut self) -> Res<Vec<f64>> {
        let (w, h) = self.size;
        self.focus()?;
        let strip = Area((w / 5) as i16, (h - 130) as i16, w * 7 / 10, 130);
        let up = std::env::var("BENCH_BOX").map_or(Ok(34), |v| v.parse::<u16>())?;
        self.point(Area(strip.0, (h - up) as i16, strip.2, 0))?;
        self.press(4, 5, 1)?;
        sleep(Duration::from_millis(500));
        let key = self.keyboard()?;
        let (mut waits, mut missed) = (Vec::new(), 0);
        for (n, letter) in b"a cow moved some deep snow and a hen saw some ax become a dune "
            .iter()
            .cycle()
            .take(110)
            .enumerate()
        {
            let code = key(u32::from(*letter)).ok_or("no such key")?;
            while self.changed(Duration::ZERO)? {}
            let before = self.picture(strip)?;
            let from = Instant::now();
            self.press(2, 3, code)?;
            // A space moves only the caret, which also blinks: its wait isn't counted. Ten letters warm it up.
            let counts = *letter != b' ' && n >= 10;
            let mut wait = None;
            while from.elapsed() < Duration::from_millis(60) {
                if self.changed(Duration::from_millis(1))? && wait.is_none() {
                    let now = ms(from.elapsed());
                    if columns(&before, &self.picture(strip)?, strip.2 as usize) >= 5 {
                        wait = Some(now);
                    }
                }
            }
            if counts {
                missed += usize::from(wait.is_none());
                waits.push(wait.unwrap_or(60.0));
            }
        }
        if missed * 10 > waits.len() {
            eprintln!("{missed} of {} letters never showed in 60 ms", waits.len());
        }
        waits.sort_by(f64::total_cmp);
        Ok(waits)
    }
}

/// `<x>,<y>` in the window.
fn spot(at: &str) -> Res<Area> {
    let (x, y) = at.split_once(',').ok_or("a spot is <x>,<y>")?;
    Ok(Area(x.parse()?, y.parse()?, 0, 0))
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

fn at(sorted: &[f64], q: f64) -> f64 {
    sorted[((sorted.len() - 1) as f64 * q).round() as usize]
}

fn frames(name: &str, drawn: &[f64], took: Duration, cpu: f64) -> String {
    let worst = drawn.windows(2).map(|w| w[1] - w[0]).fold(0.0, f64::max);
    format!(
        "\"{name}Fps\":{:.1},\"{name}WorstMs\":{worst:.1},\"{name}CpuPercent\":{:.1}",
        drawn.len() as f64 / took.as_secs_f64(),
        cpu / ms(took) * 100.0
    )
}

fn pixels(p: &[u8]) -> std::slice::Iter<'_, [u8; 4]> {
    p.as_chunks().0.iter()
}

/// Pixels that differ.
fn differ(a: &[u8], b: &[u8]) -> usize {
    pixels(a)
        .zip(pixels(b))
        .filter(|(a, b)| a[..3] != b[..3])
        .count()
}

fn one_colour(p: &[u8]) -> bool {
    pixels(p).all(|q| q[..3] == p[..3])
}

/// Columns of pixels that differ: a letter changes several, a caret two.
fn columns(a: &[u8], b: &[u8], width: usize) -> usize {
    let mut hit = HashSet::new();
    hit.extend(
        pixels(a)
            .zip(pixels(b))
            .enumerate()
            .filter(|(_, (a, b))| a[..3] != b[..3])
            .map(|(i, _)| i % width),
    );
    hit.len()
}

/// The program and every process it started.
fn tree(root: u32) -> Vec<u32> {
    let parents: Vec<(u32, u32)> = fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().to_str()?.parse().ok())
        .filter_map(|pid: u32| {
            Some((
                pid,
                stat(&format!("/proc/{pid}/stat"))?.get(1)?.parse().ok()?,
            ))
        })
        .collect();
    let mut all = vec![root];
    let mut i = 0;
    while let Some(&p) = all.get(i) {
        all.extend(
            parents
                .iter()
                .filter(|(_, parent)| *parent == p)
                .map(|(pid, _)| *pid),
        );
        i += 1;
    }
    all
}

/// A stat file's fields after the name, which may hold spaces: state, parent, …
fn stat(file: &str) -> Option<Vec<String>> {
    Some(
        fs::read_to_string(file)
            .ok()?
            .rsplit_once(')')?
            .1
            .split_whitespace()
            .map(String::from)
            .collect(),
    )
}

/// Processor time so far of all its processes: from schedstat, in ns, since stat counts in 10 ms steps.
fn cpu_ms(root: u32) -> Res<f64> {
    let ns: u64 = threads(root)
        .iter()
        .filter_map(|t| {
            fs::read_to_string(format!("{t}/schedstat"))
                .ok()?
                .split_whitespace()
                .next()?
                .parse::<u64>()
                .ok()
        })
        .sum();
    if ns == 0 {
        Err("the program ended, or no schedstat".into())
    } else {
        Ok(ns as f64 / 1e6)
    }
}

fn threads(root: u32) -> Vec<String> {
    tree(root)
        .iter()
        .filter_map(|p| fs::read_dir(format!("/proc/{p}/task")).ok())
        .flatten()
        .flatten()
        .map(|t| t.path().display().to_string())
        .collect()
}

/// Times a thread slept and was woken again.
fn wakes(root: u32) -> i64 {
    threads(root)
        .iter()
        .filter_map(|t| {
            fs::read_to_string(format!("{t}/status"))
                .ok()?
                .lines()
                .find_map(|l| {
                    l.strip_prefix("voluntary_ctxt_switches:")?
                        .trim()
                        .parse::<i64>()
                        .ok()
                })
        })
        .sum()
}

/// MB: PSS, which counts a page shared by n processes as 1/n in each, and RSS.
fn memory(root: u32) -> (f64, f64) {
    let mut sum = (0.0, 0.0);
    for p in tree(root) {
        let rollup = fs::read_to_string(format!("/proc/{p}/smaps_rollup")).unwrap_or_default();
        let kb = |name: &str| {
            rollup
                .lines()
                .find_map(|l| {
                    l.strip_prefix(name)?
                        .split_whitespace()
                        .next()?
                        .parse::<f64>()
                        .ok()
                })
                .unwrap_or(0.0)
        };
        sum = (sum.0 + kb("Pss:") / 1024.0, sum.1 + kb("Rss:") / 1024.0);
    }
    sum
}
