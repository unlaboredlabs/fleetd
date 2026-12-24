//! What the performance panel says, from what was measured: a verdict in words first (is it smooth, and if not, what
//! holds it back: the computer behind it, the way here or this one), then the measures under quiet labels. Only what
//! was measured; nothing is estimated. Times are milliseconds on one clock.

use std::collections::BTreeSet;

use link::calls::screens::{Cap, Count, Kind, Perf};

/// Seconds the graph keeps.
pub const HISTORY: usize = 60;
/// The two measures a rate is over are at least this far apart where they can be: a frame either side of an edge
/// doesn't move it then.
const WINDOW: f64 = 2_000.0;
/// A screen with no frame for this long is still, not slow: nothing changed on it.
const STILL: f64 = 2_000.0;
/// The computer's measures older than this are a still screen's: shown, but not judged on.
const STALE: f64 = 3_000.0;
/// Frames are counted no longer than this, should no measure come to count them by.
const FORGET: f64 = 30_000.0;
/// "Slowed here" takes at least this many frames a second lost here: at a few a second a tenth is under one.
const LOST_HERE: u32 = 2;
/// Of the frames that could have shown, this part lost is slow.
pub const LOST: f64 = 0.1;

/// One second's measures, all over the same frames: drawn ≤ came ≤ made.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Second {
    /// The screen's computer says what it made: without, what came and was drawn is all there is.
    pub measured: bool,
    pub made: u32,
    pub came: u32,
    pub drawn: u32,
    pub kbps: u32,
    /// From a picture's bytes to its pixels, the median.
    pub decode: Option<f64>,
}

/// A second of the graph.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Bar {
    pub made: Option<u32>,
    pub shown: u32,
}

#[derive(Clone, Debug, Default)]
pub struct Now {
    pub viewer: Second,
    pub history: Vec<Bar>,
    /// Of the picture last drawn: it may be smaller than the screen.
    pub picture: Option<(u32, u32)>,
    /// Since a frame last came.
    pub quiet: Option<f64>,
    /// The computer's newest measures, and how old they are.
    pub perf: Option<(Perf, f64)>,
}

struct Stamp {
    at: f64,
    seq: u64,
    sent: u64,
}

struct Came {
    at: f64,
    seq: u64,
    bytes: usize,
}

/// Counts one screen's frames. Its measures each say how many it has sent and the number of the frame they were taken
/// at, so between two of them what was made, came and was drawn is counted over the same run of numbers.
#[derive(Default)]
pub struct Meter {
    stamps: Vec<Stamp>,
    came: Vec<Came>,
    drew: BTreeSet<u64>,
    link: Option<u64>,
    history: Vec<Bar>,
    picture: Option<(u32, u32)>,
    last: Option<f64>,
    perf: Option<(Perf, f64)>,
    decodes: Vec<f64>,
}

impl Meter {
    pub fn came(&mut self, count: &Count, bytes: usize, now: f64) {
        // Another link to its computer counts from the start again.
        if self.link != Some(count.link) {
            self.link = Some(count.link);
            self.stamps.clear();
            self.came.clear();
            self.drew.clear();
        }
        self.last = Some(now);
        self.came.retain(|c| c.at > now - FORGET);
        let seq = count.seq;
        self.came.push(Came { at: now, seq, bytes });
        if let Some(perf) = &count.perf {
            if self.stamps.last().is_none_or(|last| perf.seq > last.seq) {
                let (seq, sent) = (perf.seq, perf.sent);
                self.stamps.push(Stamp { at: now, seq, sent });
            }
            self.perf = Some(((**perf).clone(), now));
        }
    }

    pub fn drew(&mut self, seq: u64, size: (u32, u32), took: f64) {
        self.drew.insert(seq);
        self.picture = Some(size);
        self.decodes.push(took);
    }

    /// The rates now, and the second into the graph.
    pub fn second(&mut self, now: f64) -> Now {
        let mut viewer = if self.stamps.is_empty() { self.unmeasured(now) } else { self.measured(now) };
        let made = viewer.measured.then_some(viewer.made);
        self.history.push(Bar { made, shown: viewer.drawn });
        let over = self.history.len().saturating_sub(HISTORY);
        self.history.drain(..over);
        let mut decodes = std::mem::take(&mut self.decodes);
        decodes.sort_by(f64::total_cmp);
        viewer.decode = decodes.get(decodes.len() / 2).copied();
        Now {
            viewer,
            history: self.history.clone(),
            picture: self.picture,
            quiet: self.last.map(|at| now - at),
            perf: self.perf.as_ref().map(|(perf, at)| (perf.clone(), now - at)),
        }
    }

    fn measured(&mut self, now: f64) -> Second {
        let none = Second { measured: true, ..Second::default() };
        let Some(last) = self.stamps.last().map(|b| b.at) else { return none };
        let from = self.stamps.iter().rposition(|st| last - st.at >= WINDOW).unwrap_or(0);
        self.stamps.drain(..from);
        let [a, .., b] = &self.stamps[..] else { return none };
        if now - b.at >= STILL {
            return none;
        }
        let since = a.seq;
        self.came.retain(|c| c.seq > since);
        self.drew.retain(|seq| *seq > since);
        let run = || self.came.iter().filter(|c| c.seq <= b.seq);
        let drawn = self.drew.range(..=b.seq).count();
        let sent = b.sent.saturating_sub(a.sent) as usize;
        rates(b.at - a.at, true, sent, run().count(), drawn, run().map(|c| c.bytes).sum())
    }

    fn unmeasured(&mut self, now: f64) -> Second {
        self.came.retain(|c| c.at > now - WINDOW);
        let Some(first) = self.came.first() else {
            self.drew.clear();
            return Second::default();
        };
        let (at, since) = (first.at, first.seq);
        self.drew.retain(|seq| *seq >= since);
        let drawn = self.came.iter().filter(|c| self.drew.contains(&c.seq)).count();
        rates(
            (now - at).min(WINDOW),
            false,
            0,
            self.came.len(),
            drawn,
            self.came.iter().map(|c| c.bytes).sum(),
        )
    }
}

fn rates(over: f64, measured: bool, made: usize, came: usize, drawn: usize, bytes: usize) -> Second {
    let per = 1_000.0 / over.max(1.0);
    let rate = |n: usize| (n as f64 * per).round() as u32;
    Second {
        measured,
        made: rate(made),
        came: rate(came),
        drawn: rate(drawn),
        kbps: (bytes as f64 * 8.0 * per / 1_000.0).round() as u32,
        decode: None,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Good,
    Bad,
    Quiet,
}

#[derive(Debug, PartialEq)]
pub struct Verdict {
    pub word: &'static str,
    pub line: String,
    /// Why, where the line alone doesn't say.
    pub detail: Option<&'static str>,
    pub tone: Tone,
}

fn a_second(n: u32) -> String {
    format!("{n} a second")
}

fn ms(n: f64) -> String {
    if n < 10.0 { format!("{n:.1} ms") } else { format!("{} ms", n.round()) }
}

fn rate(kbps: u32) -> String {
    if kbps >= 1_000 { format!("{:.1} Mbit/s", f64::from(kbps) / 1_000.0) } else { format!("{kbps} kbit/s") }
}

/// Still, smooth, or slowed and by what. The computer first, where its load holds the rate; then lost frames, a tenth
/// or more of what was sent: on the way as far as the sender skipped them, here as far as they came undrawn, whichever
/// is more; then the way where it holds the rate. A budget alone, with nothing lost, isn't slow.
pub fn verdict(now: Option<&Now>) -> Verdict {
    let says = |word, line: String, tone| Verdict {
        word,
        line,
        detail: None,
        tone,
    };
    let Some(now) = now else {
        return says("Measuring", "The first second’s measures come next".into(), Tone::Quiet);
    };
    let viewer = &now.viewer;
    match now.quiet {
        None => return says("Still", "No frame has come yet".into(), Tone::Quiet),
        Some(quiet) if quiet >= STILL => {
            let line = format!("Nothing changed on the screen for {} s", (quiet / 1_000.0).round());
            return says("Still", line, Tone::Quiet);
        }
        Some(_) => {}
    }
    if !viewer.measured {
        return Verdict {
            detail: Some("This machine doesn’t send these measures yet"),
            ..says("Not measured", format!("{} shown here", a_second(viewer.drawn)), Tone::Quiet)
        };
    }
    let perf = now.perf.as_ref().filter(|(_, age)| *age < STALE).map(|(perf, _)| perf);
    let link = perf.and_then(|p| p.link.as_ref());
    let cap = perf.and_then(|p| p.cap_by.as_ref());
    if let (Some(perf), Some(Cap::Busy)) = (perf, cap) {
        let cpu = perf.cpu.map_or(String::new(), |cpu| format!(" (CPU {cpu}%)"));
        let line = match perf.cap_fps {
            Some(most) => format!("It’s busy{cpu}: at most {}", a_second(most)),
            None => format!("It’s busy{cpu}"),
        };
        return says("Slowed by the machine", line, Tone::Bad);
    }
    let made = viewer.made;
    let way = link.map_or(0, |l| l.skipped).min(made);
    let reached = made - way;
    let here = reached.saturating_sub(viewer.drawn);
    let budget = |before: &str, after: &str| {
        let gets = link.and_then(|l| l.budget);
        gets.map_or(String::new(), |kbps| format!("{before}{}{after}", rate(kbps)))
    };
    if made >= 5 && f64::from(way + here) >= f64::from(made) * LOST && (way >= here || here >= LOST_HERE) {
        if way >= here {
            let line = format!("{way} of {made} frames a second skipped on the way{}", budget(": it gets ", " through"));
            return says("Slowed on the way", line, Tone::Bad);
        }
        let line = format!("This window showed {} of the {reached} frames that reached it", viewer.drawn);
        return says("Slowed here", line, Tone::Bad);
    }
    if cap == Some(&Cap::Link) {
        let line = format!("Only {} get through{}", a_second(made), budget(", at ", ""));
        return says("Slowed on the way", line, Tone::Bad);
    }
    let trip = link.map_or(String::new(), |l| format!(", {} round trip", ms(f64::from(l.rtt_ms))));
    says("Smooth", format!("{}{trip}", a_second(viewer.drawn)), Tone::Good)
}

#[derive(Debug, PartialEq)]
pub struct Row {
    pub label: &'static str,
    pub value: String,
    pub note: Option<String>,
    pub bad: bool,
}

pub struct Group {
    pub label: String,
    pub rows: Vec<Row>,
}

pub struct Where<'a> {
    pub kind: Kind,
    /// The screen's own size.
    pub screen: Option<(u32, u32)>,
    /// How wide its picture is here, in this display's own pixels.
    pub wide: Option<f32>,
    pub machine: Option<&'a str>,
}

fn encoder(perf: &Perf, kind: &Kind) -> String {
    let word = match &*perf.encoder {
        "jpeg" if *kind == Kind::Browser => "Chrome’s JPEGs",
        "jpeg" => "JPEG",
        "x264" => "x264 on the CPU",
        "hardware" => "the Mac’s hardware",
        "emulator" => "Android’s own",
        "h264" => "H.264",
        other => other,
    };
    word.into()
}

/// The measures, in groups: the stream, its delay, the computer. One not taken is left out.
pub fn groups(now: Option<&Now>, at: &Where) -> Vec<Group> {
    let row = |label, value: String| Row {
        label,
        value,
        note: None,
        bad: false,
    };
    let noted = |label, value, note: String, bad| Row {
        note: Some(note),
        bad,
        ..row(label, value)
    };
    let perf = now.and_then(|n| n.perf.as_ref()).map(|(perf, _)| perf);
    let link = perf.and_then(|p| p.link.as_ref());
    let viewer = now.map(|n| &n.viewer);

    let mut stream = Vec::new();
    stream.extend(viewer.map(|v| row("Shown", a_second(v.drawn))));
    if let Some(v) = viewer.filter(|v| v.measured) {
        let skipped = link.map_or(0, |l| l.skipped);
        let sent = a_second(v.made);
        stream.push(match skipped {
            0 => row("Sent", sent),
            _ => noted("Sent", sent, format!("{skipped} skipped on the way"), true),
        });
    }
    // Its most a second only where something holds it under what its encoder makes.
    let held = perf.and_then(|p| match (&p.cap_by, p.cap_fps) {
        (Some(Cap::Busy), Some(most)) => Some((most, "held back by the machine’s load")),
        (Some(Cap::Link), Some(most)) => Some((most, "held back by what the connection carries")),
        _ => None,
    });
    stream.extend(held.map(|(most, why)| noted("At most", a_second(most), why.into(), true)));
    if let Some(screen) = at.screen {
        let size = |(w, h): (u32, u32)| format!("{w} × {h}");
        let shown = now.and_then(|n| n.picture).unwrap_or(screen);
        stream.push(match shown == screen {
            true => row("Picture", size(screen)),
            false => noted("Picture", size(shown), format!("of {}", size(screen)), false),
        });
        if let Some(wide) = at.wide.filter(|w| *w > 0.0) {
            let part = (wide / shown.0.max(1) as f32 * 100.0).round();
            let how = match part {
                p if p < 100.0 => "to fit here",
                p if p > 100.0 => "up to fit here",
                _ => "pixel for pixel",
            };
            stream.push(noted("Scaled", format!("{part}%"), how.into(), false));
        }
    }
    stream.extend(viewer.map(|v| row("Data", rate(v.kbps))));
    stream.push(row("Path", "Through the workspace".into()));

    let mut delay = Vec::new();
    if let Some(link) = link {
        delay.push(noted("Round trip", ms(f64::from(link.rtt_ms)), "to the workspace".into(), false));
        if link.queue_ms > 0 {
            let queued = row("Queued", ms(f64::from(link.queue_ms)));
            delay.push(Row { bad: link.queue_ms >= 100, ..queued });
        }
        if let Some(budget) = link.budget {
            delay.push(noted("Gets through", rate(budget), "the most the sender allows".into(), false));
        }
    }
    delay.extend(perf.map(|p| match p.encode_ms {
        Some(took) => noted("Encoder", ms(took), encoder(p, &at.kind), false),
        None => row("Encoder", encoder(p, &at.kind)),
    }));
    let decode = viewer.and_then(|v| v.decode);
    delay.extend(decode.map(|took| noted("Decode", ms(took), "here".into(), false)));

    let full = |label, part: u32| Row {
        bad: part >= 90,
        ..row(label, format!("{part}%"))
    };
    let cpu = perf.and_then(|p| {
        let note = p.cores.map(|n| format!("of {n} core{}", if n == 1 { "" } else { "s" }));
        p.cpu.map(|cpu| Row { note, ..full("CPU", cpu) })
    });
    let memory = perf.and_then(|p| p.memory).map(|part| full("Memory", part));

    let machine = at.machine.unwrap_or("Machine");
    let all = [("Stream", stream), ("Delay", delay), (machine, cpu.into_iter().chain(memory).collect())];
    let all = all.into_iter().filter(|(_, rows)| !rows.is_empty());
    all.map(|(label, rows)| Group { label: label.into(), rows }).collect()
}

#[cfg(test)]
mod tests {
    use link::calls::screens::LinkPerf;

    use super::*;

    fn perf(seq: u64, sent: u64) -> Perf {
        Perf {
            sent,
            seq,
            fps: 30,
            kbps: 900,
            encoder: "jpeg".into(),
            encode_ms: None,
            cap_fps: None,
            cap_by: None,
            cores: Some(4),
            cpu: Some(35),
            memory: Some(92),
            link: Some(LinkPerf {
                rtt_ms: 24,
                queue_ms: 0,
                kbps: None,
                budget: Some(4_200),
                skipped: 0,
            }),
        }
    }

    /// Four seconds at `made` frames each: every `lost`th comes and isn't drawn.
    fn run(meter: &mut Meter, made: u64, lost: u64, of: impl Fn(Perf) -> Perf) -> Now {
        let mut now = Now::default();
        for second in 0..4 {
            for i in 0..made {
                let seq = second * made + i + 1;
                let at = (second * 1_000) as f64 + i as f64 * 1_000.0 / made as f64;
                let perf = (i == 0).then(|| Box::new(of(perf(seq, seq))));
                meter.came(&Count { seq, link: 1, perf }, 1_250, at);
                if lost == 0 || !seq.is_multiple_of(lost) {
                    meter.drew(seq, (640, 400), 3.0);
                }
            }
            now = meter.second((second * 1_000) as f64 + 999.0);
        }
        now
    }

    #[test]
    fn a_steady_screen_is_smooth_and_its_rates_are_over_the_same_frames() {
        let now = run(&mut Meter::default(), 30, 0, |p| p);
        let Second { measured, made, came, drawn, kbps, .. } = now.viewer;
        assert_eq!((measured, made, came, drawn, kbps), (true, 30, 30, 30, 300));
        assert_eq!(now.history.last(), Some(&Bar { made: Some(30), shown: 30 }));
        let says = verdict(Some(&now));
        assert_eq!((says.word, says.line.as_str()), ("Smooth", "30 a second, 24 ms round trip"));
        assert_eq!(verdict(None).word, "Measuring");
    }

    #[test]
    fn what_slows_a_screen_is_named_where_the_frames_went() {
        // Lost here: they came, and weren't drawn.
        let here = run(&mut Meter::default(), 20, 4, |p| p);
        let says = verdict(Some(&here));
        assert_eq!((says.word, says.line.as_str()), ("Slowed here", "This window showed 15 of the 20 frames that reached it"));
        // Skipped by who sends them.
        let way = run(&mut Meter::default(), 20, 4, |mut p| {
            p.link = p.link.map(|l| LinkPerf { skipped: 5, ..l });
            p
        });
        let says = verdict(Some(&way));
        assert_eq!(says.line, "5 of 20 frames a second skipped on the way: it gets 4.2 Mbit/s through");
        // Its computer's load comes before either.
        let busy = run(&mut Meter::default(), 20, 4, |p| Perf {
            cap_by: Some(Cap::Busy),
            cap_fps: Some(12),
            ..p
        });
        assert_eq!(verdict(Some(&busy)).line, "It’s busy (CPU 35%): at most 12 a second");
    }

    #[test]
    fn a_still_screen_isnt_slow_and_one_that_says_nothing_isnt_judged() {
        let mut meter = Meter::default();
        run(&mut meter, 10, 0, |p| p);
        let still = meter.second(9_000.0);
        assert_eq!(verdict(Some(&still)).word, "Still");
        assert_eq!(still.viewer.drawn, 0);

        let mut meter = Meter::default();
        for i in 0..20 {
            meter.came(&Count { seq: i, link: 1, perf: None }, 1_250, i as f64 * 100.0);
            meter.drew(i, (640, 400), 3.0);
        }
        let now = meter.second(2_000.0);
        let says = verdict(Some(&now));
        assert_eq!((says.word, says.line.as_str()), ("Not measured", "10 a second shown here"));
        assert_eq!(now.history, [Bar { made: None, shown: 10 }]);
    }

    #[test]
    fn a_new_link_counts_from_the_start() {
        let mut meter = Meter::default();
        run(&mut meter, 10, 0, |p| p);
        meter.came(&Count { seq: 1, link: 2, perf: Some(Box::new(perf(1, 1))) }, 1_250, 4_000.0);
        assert_eq!(meter.second(4_500.0).viewer, Second { measured: true, decode: None, ..Second::default() });
    }

    #[test]
    fn the_measures_say_only_what_was_measured() {
        let now = run(&mut Meter::default(), 30, 0, |p| p);
        let at = Where {
            kind: Kind::Browser,
            screen: Some((1280, 800)),
            wide: Some(1280.0),
            machine: Some("devbox"),
        };
        let all = groups(Some(&now), &at);
        let labels: Vec<_> = all.iter().map(|g| g.label.as_str()).collect();
        assert_eq!(labels, ["Stream", "Delay", "devbox"]);
        let of = |label: &str| all.iter().flat_map(|g| &g.rows).find(|r| r.label == label);
        assert_eq!(of("Picture").unwrap().note.as_deref(), Some("of 1280 × 800"));
        assert_eq!(of("Scaled").unwrap().value, "200%");
        assert_eq!(of("Encoder").unwrap().value, "Chrome’s JPEGs");
        assert!(of("Queued").is_none() && of("At most").is_none());
        assert!(of("Memory").unwrap().bad && !of("CPU").unwrap().bad);
        // Nothing came yet: only what is known without it.
        let none = groups(None, &Where { screen: None, wide: None, ..at });
        assert_eq!(none.iter().map(|g| g.rows.len()).collect::<Vec<_>>(), [1]);
    }
}
