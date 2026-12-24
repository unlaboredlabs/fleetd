//! The hub's calls, one file for each area, and one line below for each file.
//!
//! An area keeps what it has read and what is on its way. The window asks (`Command::Ask`), the area calls the hub
//! through its [`Desk`] and tells the window what it heard (`Event::Heard`). All of it runs on the link's thread, one
//! thing at a time, so an area needs no lock; nothing in it may wait. Another workspace gets a new area: what was
//! still on its way for the one before never arrives.
//!
//! What the hub sends is read with `wire!`, and each such type is given in `shapes`, so tests/schema.rs holds it
//! against today's schemas. Test an area with [`trial::Trial`].

use std::fmt::Debug;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::app::Handle;
use crate::conn::{CallError, Io};
use crate::json::Json;
use crate::model::{Command, Event};
use crate::space::{self, Emit};
use crate::store::Store;
use crate::wire::Shape;

pub mod alerts;
pub mod approvals;
pub mod dropped;
pub mod repo;
pub mod shown;
#[cfg(test)]
pub mod trial;

pub trait Area: Default {
    /// What the window asks for.
    type Ask: Debug + Send;
    /// What it is told.
    type Heard: Clone + Debug + PartialEq + Send;
    /// What a call's answer, a time that came or a thread that ended is known by.
    type Tag: Send + 'static;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, ask: Self::Ask);
    fn answer(
        &mut self,
        desk: &mut dyn Desk<Self>,
        tag: Self::Tag,
        answer: Result<Json<'_>, CallError>,
    );
    /// Each live event of the workspace, as the hub sends it (`type`, `data`, `machineId`, `projectId`…).
    fn event(&mut self, _: &mut dyn Desk<Self>, _kind: &str, _event: Json<'_>) {}
    /// The link is up, after the start and after each drop. `resumed`: what was read before stands, and the events
    /// missed follow. A call made while it is down fails with `offline`: what is on show is read here.
    fn connected(&mut self, _: &mut dyn Desk<Self>, _resumed: bool) {}
    /// What `later` or `aside` gave back.
    fn back(&mut self, _: &mut dyn Desk<Self>, _: Self::Tag) {}
    /// A frame that is neither an answer nor an event: a live screen's picture.
    fn frame(&mut self, _: &mut dyn Desk<Self>, _kind: &str, _frame: Json<'_>) {}
}

/// What an area can do.
pub trait Desk<A: Area> {
    /// `input` is a JSON object. The answer, or why there is none, comes to `Area::answer` with `tag`.
    fn call(&mut self, tool: &str, input: &str, timeout: Duration, tag: A::Tag);
    fn say(&mut self, heard: A::Heard);
    /// The workspace's own address, `https://…`: a file's link from a self-hosted hub is relative to it.
    fn address(&self) -> &str;
    /// The folder this app keeps its data in, every workspace's.
    fn home(&self) -> &Path;
    /// Keeps a text under a name of this area's own for the next start, in the workspace's folder and gone with it:
    /// the last content, to show while offline, or what the hub has yet to be told. Whole each time; empty is none.
    fn keep(&mut self, name: &str, text: &str);
    fn kept(&self, name: &str) -> Option<String>;
    /// `tag` comes to `Area::back` once `after` has passed.
    fn later(&mut self, after: Duration, tag: A::Tag);
    /// Runs what has to wait (a file, a hash) on a thread of its own; what it gives comes to `Area::back`.
    fn aside(&mut self, name: &str, run: Box<dyn FnOnce() -> A::Tag + Send>);
    /// A frame that is no call, as JSON; nothing while the link is down.
    fn send(&mut self, frame: &str);
}

/// A read that is wanted again and again: one on its way at a time, and one more after it when it was wanted meanwhile.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Reading {
    flying: bool,
    again: bool,
}

impl Reading {
    /// Whether to send it now.
    pub fn want(&mut self) -> bool {
        self.again = self.flying;
        !std::mem::replace(&mut self.flying, true)
    }
    /// Its answer is here; whether to send it again.
    pub fn came(&mut self) -> bool {
        self.flying = std::mem::take(&mut self.again);
        self.flying
    }
}

/// What every area shares.
struct Hold {
    /// Which workspace, counted: what comes back for an earlier one is nobody's.
    run: u64,
    address: String,
    home: PathBuf,
    store: Option<Store>,
    times: Vec<(Instant, Tag)>,
    emit: Emit,
    handle: Handle,
}

struct Seat<'a, A: Area> {
    io: &'a mut Io<space::Tag>,
    hold: &'a mut Hold,
    of: &'static str,
    tag: fn(A::Tag) -> Tag,
    heard: fn(A::Heard) -> Heard,
}

impl<A: Area> Desk<A> for Seat<'_, A> {
    fn call(&mut self, tool: &str, input: &str, timeout: Duration, tag: A::Tag) {
        let tag = space::Tag::Area(self.hold.run, (self.tag)(tag));
        self.io.call(tool, input, timeout, tag);
    }
    fn say(&mut self, heard: A::Heard) {
        (self.hold.emit)(Event::Heard((self.heard)(heard)));
    }
    fn address(&self) -> &str {
        &self.hold.address
    }
    fn home(&self) -> &Path {
        &self.hold.home
    }
    fn keep(&mut self, name: &str, text: &str) {
        if let Some(store) = &self.hold.store {
            store.save_note(&format!("{}/{name}", self.of), text);
        }
    }
    fn kept(&self, name: &str) -> Option<String> {
        let store = self.hold.store.as_ref()?;
        store.note(&format!("{}/{name}", self.of))
    }
    fn later(&mut self, after: Duration, tag: A::Tag) {
        let at = Instant::now() + after;
        self.hold.times.push((at, (self.tag)(tag)));
    }
    fn aside(&mut self, name: &str, run: Box<dyn FnOnce() -> A::Tag + Send>) {
        let tag = self.tag;
        let back = move || tag(run());
        self.hold.handle.area(self.hold.run, name, back);
    }
    fn send(&mut self, frame: &str) {
        self.io.frame(frame);
    }
}

macro_rules! areas {
    ($($file:ident: $name:ident,)*) => {
        $(pub mod $file;)*

        /// What a screen asks: `s.send(calls::pulls::Ask::….into())`.
        #[derive(Debug)]
        pub enum Ask {
            $($name($file::Ask),)*
        }

        /// What it is told; `ui::screens::heard` hands it to the screen.
        #[derive(Clone, Debug, PartialEq)]
        pub enum Heard {
            $($name($file::Heard),)*
        }

        pub enum Tag {
            $($name($file::Tag),)*
        }

        $(impl From<$file::Ask> for Command {
            fn from(ask: $file::Ask) -> Self {
                Command::Ask(Ask::$name(ask))
            }
        })*

        pub(crate) struct Areas {
            hold: Hold,
            $($file: $file::Area,)*
        }

        impl Areas {
            pub fn new(home: PathBuf, handle: Handle, emit: Emit) -> Self {
                let hold = Hold { run: 0, address: String::new(), home, store: None, times: Vec::new(), emit, handle };
                Areas { hold, $($file: Default::default(),)* }
            }

            /// Another workspace, at this address and with this store, or none.
            pub fn clear(&mut self, address: String, store: Option<Store>) {
                self.hold.address = address;
                self.hold.store = store;
                self.hold.run += 1;
                self.hold.times.clear();
                $(self.$file = Default::default();)*
            }

            pub fn ask(&mut self, io: &mut Io<space::Tag>, ask: Ask) {
                let hold = &mut self.hold;
                match ask {
                    $(Ask::$name(ask) => {
                        let mut seat = Seat { io, hold, of: stringify!($file), tag: Tag::$name, heard: Heard::$name };
                        self.$file.ask(&mut seat, ask);
                    })*
                }
            }

            pub fn answer(
                &mut self,
                io: &mut Io<space::Tag>,
                run: u64,
                tag: Tag,
                answer: Result<Json<'_>, CallError>,
            ) {
                let hold = &mut self.hold;
                if run != hold.run {
                    return;
                }
                match tag {
                    $(Tag::$name(tag) => {
                        let mut seat = Seat { io, hold, of: stringify!($file), tag: Tag::$name, heard: Heard::$name };
                        self.$file.answer(&mut seat, tag, answer);
                    })*
                }
            }

            pub fn back(&mut self, io: &mut Io<space::Tag>, run: u64, tag: Tag) {
                let hold = &mut self.hold;
                if run != hold.run {
                    return;
                }
                match tag {
                    $(Tag::$name(tag) => {
                        let mut seat = Seat { io, hold, of: stringify!($file), tag: Tag::$name, heard: Heard::$name };
                        self.$file.back(&mut seat, tag);
                    })*
                }
            }

            pub fn event(&mut self, io: &mut Io<space::Tag>, kind: &str, event: Json<'_>) {
                $({
                    let hold = &mut self.hold;
                    let mut seat = Seat { io, hold, of: stringify!($file), tag: Tag::$name, heard: Heard::$name };
                    self.$file.event(&mut seat, kind, event);
                })*
            }

            pub fn connected(&mut self, io: &mut Io<space::Tag>, resumed: bool) {
                $({
                    let hold = &mut self.hold;
                    let mut seat = Seat { io, hold, of: stringify!($file), tag: Tag::$name, heard: Heard::$name };
                    self.$file.connected(&mut seat, resumed);
                })*
            }

            pub fn frame(&mut self, io: &mut Io<space::Tag>, kind: &str, frame: Json<'_>) {
                $({
                    let hold = &mut self.hold;
                    let mut seat = Seat { io, hold, of: stringify!($file), tag: Tag::$name, heard: Heard::$name };
                    self.$file.frame(&mut seat, kind, frame);
                })*
            }
        }

        /// The calls the areas make, for tests/schema.rs.
        pub const CALLS: &[&[&str]] = &[$($file::CALLS,)*];

        /// What they read, for the same.
        pub fn shapes() -> Vec<Shape> {
            [$($file::shapes(),)*].into_iter().flatten().collect()
        }
    };
}

impl Areas {
    pub fn due(&self) -> Option<Instant> {
        self.hold.times.iter().map(|t| t.0).min()
    }

    /// Hands back the times that have come.
    pub fn work(&mut self, io: &mut Io<space::Tag>) {
        let now = Instant::now();
        while let Some(i) = self.hold.times.iter().position(|t| t.0 <= now) {
            let (_, tag) = self.hold.times.swap_remove(i);
            self.back(io, self.hold.run, tag);
        }
    }
}

areas! {
    agents: Agents,
    pulls: Pulls,
    plan: Plan,
    files: Files,
    find: Find,
    projects: Projects,
    start: Start,
    automations: Automations,
    skills: Skills,
    settings: Settings,
    bots: Bots,
    models: Models,
    connections: Connections,
    vault: Vault,
    machines: Machines,
    admin: Admin,
    factory: Factory,
    time: Time,
    screens: Screens,
    names: Names,
    blocks: Blocks,
}
