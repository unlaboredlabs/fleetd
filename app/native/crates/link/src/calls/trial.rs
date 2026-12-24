//! An area at a desk without a hub, for tests: what it called and said, and answers by hand.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use super::{Area, Desk};
use crate::conn::CallError;
use crate::json::Json;

pub struct Trial<A: Area> {
    pub area: A,
    pub table: Table<A>,
}

pub struct Table<A: Area> {
    /// The calls not yet answered, oldest first: the tool, its input and the tag.
    pub calls: Vec<(String, String, A::Tag)>,
    pub said: Vec<A::Heard>,
    pub later: Vec<(Duration, A::Tag)>,
    pub sent: Vec<String>,
    /// What it keeps, by name; put here first what an earlier start had kept.
    pub kept: BTreeMap<String, String>,
}

impl<A: Area> Desk<A> for Table<A> {
    fn call(&mut self, tool: &str, input: &str, _: Duration, tag: A::Tag) {
        assert!(Json::parse_str(input).is_some(), "{tool}: {input}");
        self.calls.push((tool.into(), input.into(), tag));
    }
    fn say(&mut self, heard: A::Heard) {
        self.said.push(heard);
    }
    fn address(&self) -> &str {
        "https://devbox.example"
    }
    fn home(&self) -> &Path {
        Path::new("/nowhere")
    }
    fn keep(&mut self, name: &str, text: &str) {
        match text {
            "" => self.kept.remove(name),
            _ => self.kept.insert(name.into(), text.into()),
        };
    }
    fn kept(&self, name: &str) -> Option<String> {
        self.kept.get(name).cloned()
    }
    fn later(&mut self, after: Duration, tag: A::Tag) {
        self.later.push((after, tag));
    }
    fn aside(&mut self, _: &str, run: Box<dyn FnOnce() -> A::Tag + Send>) {
        self.later.push((Duration::ZERO, run()));
    }
    fn send(&mut self, frame: &str) {
        self.sent.push(frame.into());
    }
}

impl<A: Area> Default for Trial<A> {
    fn default() -> Self {
        let table = Table {
            calls: Vec::new(),
            said: Vec::new(),
            later: Vec::new(),
            sent: Vec::new(),
            kept: BTreeMap::new(),
        };
        let area = A::default();
        Trial { area, table }
    }
}

impl<A: Area> Trial<A> {
    pub fn ask(&mut self, ask: A::Ask) {
        self.area.ask(&mut self.table, ask);
    }
    pub fn connected(&mut self, resumed: bool) {
        self.area.connected(&mut self.table, resumed);
    }
    /// A live event, whole: `{"type":"…","data":{…}}`.
    pub fn event(&mut self, json: &str) {
        let event = Json::parse_str(json).expect("an event");
        let kind = event.get("type").and_then(Json::str).expect("its type");
        self.area.event(&mut self.table, &kind, event);
    }
    pub fn frame(&mut self, json: &str) {
        let frame = Json::parse_str(json).expect("a frame");
        let kind = frame.get("t").and_then(Json::str).expect("its kind");
        self.area.frame(&mut self.table, &kind, frame);
    }
    /// Answers the oldest call to `tool`, and gives what it was asked with.
    pub fn answer(&mut self, tool: &str, json: &str) -> String {
        let (input, tag) = self.take(tool);
        let json = Json::parse_str(json).expect("an answer");
        self.area.answer(&mut self.table, tag, Ok(json));
        input
    }
    pub fn refuse(&mut self, tool: &str, error: CallError) -> String {
        let (input, tag) = self.take(tool);
        self.area.answer(&mut self.table, tag, Err(error));
        input
    }
    /// The first thing it waits for comes.
    pub fn back(&mut self) {
        let (_, tag) = self.table.later.remove(0);
        self.area.back(&mut self.table, tag);
    }
    fn take(&mut self, tool: &str) -> (String, A::Tag) {
        let at = self.table.calls.iter().position(|c| c.0 == tool);
        let at = at.unwrap_or_else(|| panic!("no call to {tool} waits"));
        let (_, input, tag) = self.table.calls.remove(at);
        (input, tag)
    }
}

/// An area made up here: a list read when asked for and when it changed, a second at least between two reads.
#[derive(Default)]
struct List {
    shown: bool,
    waits: bool,
    reading: super::Reading,
}

impl List {
    fn read(&mut self, desk: &mut dyn Desk<Self>) {
        if self.reading.want() {
            desk.call("list", "{}", crate::conn::CALL_TIMEOUT, true);
        }
    }
}

impl Area for List {
    type Ask = ();
    type Heard = Option<u64>;
    /// Of a call; else of the wait.
    type Tag = bool;

    fn ask(&mut self, desk: &mut dyn Desk<Self>, (): ()) {
        self.shown = true;
        self.read(desk);
    }
    fn answer(&mut self, desk: &mut dyn Desk<Self>, _: bool, got: Result<Json<'_>, CallError>) {
        desk.say(got.ok().and_then(|j| j.get("n")?.u64()));
        if self.reading.came() {
            desk.call("list", "{}", crate::conn::CALL_TIMEOUT, true);
        }
    }
    fn event(&mut self, desk: &mut dyn Desk<Self>, kind: &str, _: Json<'_>) {
        if self.shown && kind == "list.changed" && !std::mem::replace(&mut self.waits, true) {
            desk.later(Duration::from_secs(1), false);
        }
    }
    fn back(&mut self, desk: &mut dyn Desk<Self>, _: bool) {
        self.waits = false;
        self.read(desk);
    }
}

#[test]
fn a_burst_of_changes_is_one_more_read() {
    let mut t = Trial::<List>::default();
    t.event(r#"{"type":"list.changed"}"#);
    assert!(t.table.later.is_empty(), "nothing is read that isn't shown");
    t.ask(());
    for _ in 0..3 {
        t.event(r#"{"type":"list.changed"}"#);
    }
    assert_eq!(t.table.later.len(), 1);
    t.back();
    assert_eq!(t.table.calls.len(), 1, "one on its way at a time");
    assert_eq!(t.answer("list", r#"{"n":1}"#), "{}");
    t.refuse("list", CallError::offline());
    assert_eq!(t.table.said, [Some(1), None]);
    assert!(t.table.calls.is_empty() && t.table.sent.is_empty());
}
