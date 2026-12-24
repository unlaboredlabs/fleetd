//! Stands in for Rune's player until the app is built with it (`media`, `macos-media`): it plays nothing and says so,
//! so a recording's video can be kept in a file and its steps still play.

use std::sync::Arc;

use rune::{El, SurfaceFit, Waker};

pub trait ByteStream: Send + Sync {
    fn len(&self) -> u64;
    fn mime(&self) -> &str;
    fn ext(&self) -> &str;
    #[allow(dead_code, reason = "only a player reads it")]
    fn read_at(&self, offset: u64, to: &mut [u8]) -> std::io::Result<usize>;
}

pub trait Video {
    fn video(self, player: &Player, fit: SurfaceFit) -> El;
}

impl Video for El {
    fn video(self, _: &Player, _: SurfaceFit) -> El {
        self
    }
}

#[derive(PartialEq)]
pub enum PlayerState {
    Ended,
    Failed(String),
}

pub struct MediaStream(Arc<dyn ByteStream>);

impl MediaStream {
    pub fn new(from: Arc<dyn ByteStream>) -> MediaStream {
        MediaStream(from)
    }
}

pub struct Player(MediaStream);

impl Player {
    pub fn video_only(from: MediaStream) -> Player {
        Player(from)
    }

    pub fn state(&self) -> PlayerState {
        let of = &self.0.0;
        PlayerState::Failed(format!("no player for {} bytes of {}, .{}", of.len(), of.mime(), of.ext()))
    }

    pub fn natural_size(&self) -> Option<(u32, u32)> {
        None
    }

    pub fn is_seeking(&self) -> bool {
        false
    }

    pub fn time(&self) -> f64 {
        0.0
    }

    pub fn presented_time(&self) -> Option<f64> {
        None
    }

    pub fn set_waker(&self, _: Waker) {}
    pub fn preload(&self) {}
    pub fn play(&self) {}
    pub fn pause(&self) {}
    pub fn seek(&self, _: f64) {}
    pub fn set_rate(&self, _: f32) {}
    pub fn step(&self, _: i32) {}
}
