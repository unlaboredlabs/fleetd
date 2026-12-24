//! What is remembered between runs: which build is new here, how its first runs went, and which builds to leave alone.
//!
//! A build an update put in is on trial until one run of it lasts ten minutes. Two runs in a row that end without a
//! goodbye send it back to the build before it, and it is never downloaded again. A build that was gone back to, or that
//! a person installed, is never judged: there is nothing better to go to.
use std::fmt::Write as _;
use std::fs;
use std::io::{self, Write as _};
use std::path::Path;

use super::feed::Version;

/// So many bad runs in a row, and the build before it comes back.
const BAD: u32 = 2;
/// Builds to leave alone are kept this many back: the newest is the only one a feed still offers.
const SKIPS: usize = 20;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Kept {
    /// The build on trial.
    pub trial: Option<Version>,
    pub bad: u32,
    /// The build on trial started and hasn't said goodbye.
    pub running: bool,
    /// What went wrong last, and wasn't followed by a build that works.
    pub back_from: Option<Version>,
    pub skip: Vec<Version>,
}

impl Kept {
    pub fn read(file: &Path) -> Self {
        let mut kept = Self::default();
        for line in fs::read_to_string(file).unwrap_or_default().lines() {
            let Some((name, value)) = line.split_once(' ') else {
                continue;
            };
            match name {
                "trial" => kept.trial = Version::read(value),
                "bad" => kept.bad = value.parse().unwrap_or(0),
                "running" => kept.running = value == "yes",
                "back-from" => kept.back_from = Version::read(value),
                "skip" => kept.skip.extend(Version::read(value)),
                _ => {}
            }
        }
        kept
    }

    /// Whole or not at all: a full disk or a pulled plug leaves what was there.
    pub fn write(&self, file: &Path) -> io::Result<()> {
        let mut text = String::new();
        if let Some(v) = self.trial {
            let running = if self.running { "yes" } else { "no" };
            let _ = write!(text, "trial {v}\nbad {}\nrunning {running}\n", self.bad);
        }
        if let Some(v) = self.back_from {
            let _ = writeln!(text, "back-from {v}");
        }
        for v in &self.skip {
            let _ = writeln!(text, "skip {v}");
        }
        let new = file.with_extension("new");
        let mut out = fs::File::create(&new)?;
        out.write_all(text.as_bytes())?;
        out.sync_all()?;
        fs::rename(new, file)
    }

    /// `version` was just put in.
    pub fn put(&mut self, version: Version) {
        self.trial = Some(version);
        self.bad = 0;
        self.running = false;
    }

    /// `me` starts. True: it ended badly too often, go back.
    pub fn started(&mut self, me: Version) -> bool {
        if self.trial != Some(me) {
            // A person put another build here since.
            self.trial = None;
            return false;
        }
        self.bad += u32::from(self.running);
        self.running = true;
        self.bad >= BAD
    }

    /// The person quit it.
    pub fn quit(&mut self) {
        self.running = false;
        self.bad = 0;
    }

    /// It ran long enough: it stays.
    pub fn stays(&mut self) {
        self.trial = None;
        self.back_from = None;
    }

    /// `version` doesn't work here: the one before it is back.
    pub fn back(&mut self, version: Version) {
        self.trial = None;
        self.back_from = Some(version);
        self.skips(version);
    }

    pub fn skips(&mut self, version: Version) {
        if !self.skip.contains(&version) {
            self.skip.push(version);
        }
        let old = self.skip.len().saturating_sub(SKIPS);
        self.skip.drain(..old);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OLD: Version = Version::new(0, 1, 1);
    const NEW: Version = Version::new(0, 1, 2);

    fn on_trial() -> Kept {
        let mut kept = Kept::default();
        kept.put(NEW);
        kept
    }

    #[test]
    fn two_bad_runs_in_a_row_go_back() {
        let mut kept = on_trial();
        assert!(!kept.started(NEW));
        assert!(!kept.started(NEW), "one bad run is forgiven");
        assert!(kept.started(NEW));
        kept.back(NEW);
        // The old build is back: its own bad runs send it nowhere.
        for _ in 0..5 {
            assert!(!kept.started(OLD));
        }
        assert_eq!(kept.skip, [NEW]);
        assert_eq!(kept.back_from, Some(NEW));
    }

    #[test]
    fn a_goodbye_clears_it() {
        let mut kept = on_trial();
        for _ in 0..5 {
            assert!(!kept.started(NEW));
            assert!(!kept.started(NEW));
            kept.quit();
        }
    }

    #[test]
    fn a_long_run_ends_the_trial() {
        let mut kept = on_trial();
        kept.back_from = Some(OLD);
        assert!(!kept.started(NEW));
        kept.stays();
        for _ in 0..5 {
            assert!(!kept.started(NEW));
        }
        assert_eq!(kept.back_from, None);
    }

    #[test]
    fn a_build_put_there_by_hand_is_not_judged() {
        let mut kept = on_trial();
        assert!(!kept.started(NEW));
        for _ in 0..5 {
            assert!(!kept.started(Version::new(0, 1, 3)));
        }
        assert_eq!(kept.trial, None);
    }

    #[test]
    fn it_reads_what_it_wrote_and_survives_what_it_did_not() {
        let dir = super::super::scratch("kept");
        let file = dir.join("state");
        assert_eq!(Kept::read(&file), Kept::default());
        let mut kept = on_trial();
        kept.started(NEW);
        kept.back_from = Some(OLD);
        for n in 0..30 {
            kept.skips(Version::new(0, 0, n));
        }
        assert_eq!(kept.skip.len(), SKIPS);
        kept.write(&file).unwrap();
        assert_eq!(Kept::read(&file), kept);
        fs::write(&file, b"trial x\nbad\nrunning maybe\nlater thing\n\xff").unwrap();
        assert_eq!(Kept::read(&file), Kept::default());
    }
}
