//! A phone's screenshot: on this computer's clipboard as it comes, and in a file when a person wants one.

use std::cell::RefCell;
use std::sync::Arc;

use link::calls::screens::Kind;
use rune::{Image, ImageCache, Tx};

use super::now;
use crate::State as App;
use crate::kit::Toast;

#[derive(Default)]
pub(super) struct Shots {
    cache: RefCell<Option<ImageCache>>,
    /// Being read; then it is copied.
    coming: Option<(Image, String, Arc<[u8]>)>,
}

/// "iPhone 17 2026-10-19 at 09.03.07.png".
pub(super) fn name(of: &str, at: i64, ext: &str) -> String {
    let of: String = of.chars().map(|c| if "/\\:*?\"<>|".contains(c) { '-' } else { c }).collect();
    format!("{} {}.{ext}", of.trim(), stamp(at))
}

fn stamp(at: i64) -> String {
    let t = rune::LocalTime::at(at);
    let (h, m, s) = (t.hour, t.minute, t.second);
    format!("{}-{:02}-{:02} at {h:02}.{m:02}.{s:02}", t.year, t.month as u8, t.day)
}

pub(super) fn came(s: &mut App, session: &str, bytes: Vec<u8>) {
    let me = &s.screens.sessions;
    let of = me.all().find(|x| x.id == session);
    let device = of.map_or("Phone".into(), |x| {
        let other = if x.kind == Some(Kind::Ios) { "iPhone" } else { "Android" };
        x.model.clone().unwrap_or_else(|| other.into())
    });
    let name = name(&device, now(s), "png");
    let waker = s.screens.chat.pictures.waker.clone();
    let shots = &mut s.screens.sessions.shots;
    let cache = shots.cache.get_mut().get_or_insert_with(|| ImageCache::new(waker.unwrap_or_else(|| Arc::new(|| {}))));
    let bytes: Arc<[u8]> = bytes.into();
    shots.coming = Some((cache.load(bytes.clone()), name, bytes));
}

/// Copies the one that came once it is read.
pub(super) fn tick(s: &mut App, tx: &mut Tx) -> bool {
    let shots = &mut s.screens.sessions.shots;
    let ready = shots.coming.as_ref().is_some_and(|(image, ..)| image.is_ready() || image.error().is_some());
    let Some((image, name, bytes)) = shots.coming.take_if(|_| ready) else {
        return false;
    };
    tx.copy_image_then(&image, move |s: &mut App, how, _| {
        let toast = match how {
            Ok(()) => Toast::new("Screenshot copied", "").good(),
            Err(why) => Toast::new("Couldn’t copy the screenshot", why.to_string()).bad(),
        };
        s.toast = Some(toast.action("Save", move |_, tx| save(&name, &bytes, tx)));
    });
    true
}

pub(super) fn save(name: &str, bytes: &Arc<[u8]>, tx: &mut Tx) {
    let options = rune::FileDialogOptions {
        file_name: Some(name.into()),
        ..Default::default()
    };
    let (name, bytes) = (name.to_string(), bytes.clone());
    tx.save_file(options, move |s: &mut App, to, _| {
        let why = match to {
            Ok(Some(to)) => std::fs::write(to, &bytes).err().map(|e| e.to_string()),
            Ok(None) => return,
            Err(why) => Some(why.to_string()),
        };
        s.toast = Some(match why {
            None => Toast::new(format!("Saved {name}"), "").good(),
            Some(why) => Toast::new(format!("Couldn’t save {name}"), why).bad(),
        });
    });
}
