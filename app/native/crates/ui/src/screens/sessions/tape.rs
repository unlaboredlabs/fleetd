//! A recording as it comes from the workspace: its steps with their words, and the page after each. All of it is read
//! on a thread that lives only while something is to be read, so the window waits for none of it.

use std::ops::Range;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use link::calls::screens::{File, FrameBox, Step};
use link::json::Json;
use link::wire::Wire;
use rune::Waker;

use super::dom::{Dom, Outline};
use super::step::{Did, Does, Line};

/// A file that comes in pieces, near enough in order.
#[derive(Default)]
pub(super) struct Gather {
    /// Its start, whole up to here.
    pub bytes: Vec<u8>,
    pub total: Option<u64>,
    /// Pieces that came before the one in front of them.
    early: Vec<(u64, Vec<u8>)>,
}

impl Gather {
    pub fn add(&mut self, at: u64, total: u64, bytes: Vec<u8>) {
        self.total = Some(total);
        self.early.push((at, bytes));
        while let Some(i) = self.early.iter().position(|(at, _)| *at <= self.bytes.len() as u64) {
            let (at, piece) = self.early.swap_remove(i);
            let known = self.bytes.len() - at as usize;
            self.bytes.extend_from_slice(piece.get(known..).unwrap_or_default());
        }
    }

    pub fn whole(&self) -> bool {
        self.total.is_some_and(|total| self.bytes.len() as u64 >= total)
    }
}

/// A step of a recording, in its place in the list.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Told {
    pub at: u64,
    pub does: Does,
    pub by_person: bool,
    pub line: Line,
    /// What the command named, as it named it.
    pub target: String,
    pub place: Option<FrameBox>,
    /// Which page it was done on; for one that opened a page, that one.
    pub page: Option<usize>,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Page {
    pub url: String,
    pub title: String,
    /// When it was read, in ms.
    pub at: u64,
    seq: u64,
    /// Its line in the file.
    line: Range<usize>,
}

/// What is known of a recording by now.
#[derive(Clone, Default)]
pub(super) struct Known {
    pub steps: Arc<[Told]>,
    pub pages: Arc<[Page]>,
    /// All its steps are here, whatever they come with.
    pub whole: bool,
    /// Counts what changed in the steps or the pages.
    pub rev: u32,
    /// The page of the step a person opened last.
    pub open: Option<(usize, Arc<Outline>)>,
}

enum Job {
    Piece { dom: bool, at: u64, total: u64, bytes: Vec<u8> },
    /// It has no such file, or it can't be read.
    Without { dom: bool },
    /// It is read again: what was missing of it may come after all.
    Again { dom: bool },
    /// The page of a step.
    Page(usize),
}

#[derive(Default)]
struct Inner {
    line: Vec<Job>,
    /// A thread is at it.
    runs: bool,
    known: Known,
    news: bool,
    waker: Option<Waker>,
}

/// What the thread reads from; it alone does.
#[derive(Default)]
struct Files {
    actions: Gather,
    dom: Gather,
    /// How much of each is read: whole lines only.
    read: [usize; 2],
    done: [bool; 2],
    steps: Vec<Did>,
    pages: Vec<Page>,
}

#[derive(Default)]
struct Shared {
    inner: Mutex<Inner>,
    files: Mutex<Files>,
}

pub(super) struct Tape {
    pub session: String,
    shared: Arc<Shared>,
}

fn lock<T>(of: &Mutex<T>) -> MutexGuard<'_, T> {
    of.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Which page a step was done on, by their numbers: the last before it, or for one that opens a page the one it opened.
fn page_of(pages: &[Page], seq: u64, opens: bool) -> Option<usize> {
    let before = pages.partition_point(|p| if opens { p.seq <= seq } else { p.seq < seq });
    // The first has none before it: then the one after it.
    before.checked_sub(1).or_else(|| (!opens && pages.first().is_some_and(|p| p.seq <= seq)).then_some(0))
}

fn html(files: &Files, page: &Page) -> Option<String> {
    let line = files.dom.bytes.get(page.line.clone())?;
    Some(Json::parse(line)?.get("html")?.str()?.into_owned())
}

/// The lines of a file that are whole and not read yet, with where each is.
fn lines(file: &Gather, read: &mut usize, over: bool) -> Vec<Range<usize>> {
    let mut all = Vec::new();
    while let Some(rest) = file.bytes.get(*read..).filter(|r| !r.is_empty()) {
        let end = match rest.iter().position(|b| *b == b'\n') {
            Some(end) => end,
            None if over => rest.len(),
            None => break,
        };
        all.push(*read..*read + end);
        *read = (*read + end + 1).min(file.bytes.len());
    }
    all
}

impl Files {
    fn take(&mut self, dom: bool) {
        let which = usize::from(dom);
        let file = if dom { &self.dom } else { &self.actions };
        self.done[which] |= file.whole();
        // Where the rest couldn't be read, half a line stays unread: it goes on once the file is asked for again.
        for line in lines(file, &mut self.read[which], file.whole()) {
            // One that a crash cut short is left out.
            let Some(json) = file.bytes.get(line.clone()).and_then(Json::parse) else {
                continue;
            };
            if !dom {
                self.steps.extend(Step::wire(json).as_ref().and_then(Did::of));
                continue;
            }
            let word = |key: &str| json.get(key).and_then(Json::str).unwrap_or_default().into_owned();
            let Some(seq) = json.get("seq").and_then(Json::u64) else {
                continue;
            };
            self.pages.push(Page {
                url: word("url"),
                title: word("title"),
                at: json.get("offsetMs").and_then(Json::u64).unwrap_or_default(),
                seq,
                line,
            });
        }
        if dom {
            self.pages.sort_by_key(|p| p.seq);
        } else {
            self.steps.sort_by_key(|d| d.seq);
        }
    }

    /// The list as it is known now. Names are looked up in the pages once those are all here: each is read once.
    fn told(&self) -> Vec<Told> {
        let mut last: Option<(usize, String)> = None;
        let mut all = Vec::with_capacity(self.steps.len());
        for did in &self.steps {
            let opens = matches!(did.does, Does::Open | Does::Start);
            let page = page_of(&self.pages, did.seq, opens);
            let names = matches!(did.does, Does::Click | Does::Type) && self.done == [true; 2];
            let mut name = None;
            if let Some((page, selector)) = page.zip(did.selector.as_deref()).filter(|_| names) {
                if last.as_ref().is_none_or(|(of, _)| *of != page) {
                    last = html(self, &self.pages[page]).map(|html| (page, html));
                }
                name = last.as_ref().and_then(|(_, html)| Dom::read(html).named(selector));
            }
            let title = page.map(|p| self.pages[p].title.as_str()).filter(|t| !t.is_empty());
            all.push(Told {
                at: did.at,
                does: did.does,
                by_person: did.by_person,
                line: did.line(name.as_deref(), title),
                target: did.target.clone(),
                place: did.place.clone(),
                page,
            });
        }
        all
    }

    fn outline(&self, step: usize) -> Option<Outline> {
        let did = self.steps.get(step)?;
        let opens = matches!(did.does, Does::Open | Does::Start);
        let page = page_of(&self.pages, did.seq, opens)?;
        let html = html(self, &self.pages[page])?;
        Some(Dom::read(&html).outline(did.selector.as_deref()))
    }
}

impl Shared {
    fn give(self: &Arc<Self>, job: Job) {
        let mut inner = lock(&self.inner);
        inner.line.push(job);
        if !std::mem::replace(&mut inner.runs, true) {
            let me = self.clone();
            let thread = std::thread::Builder::new().name("recording".into());
            if thread.spawn(move || me.run()).is_err() {
                inner.runs = false;
            }
        }
    }

    fn run(&self) {
        let mut files = lock(&self.files);
        loop {
            let mut inner = lock(&self.inner);
            let jobs = std::mem::take(&mut inner.line);
            if jobs.is_empty() {
                inner.runs = false;
                return;
            }
            drop(inner);
            let mut news = [false; 2];
            let mut open = None;
            for job in jobs {
                match job {
                    Job::Piece { dom, at, total, bytes } => {
                        let file = if dom { &mut files.dom } else { &mut files.actions };
                        file.add(at, total, bytes);
                        news[usize::from(dom)] = true;
                    }
                    Job::Without { dom } => {
                        files.done[usize::from(dom)] = true;
                        news[usize::from(dom)] = true;
                    }
                    Job::Again { dom } => {
                        files.done[usize::from(dom)] = false;
                        news[usize::from(dom)] = true;
                    }
                    Job::Page(step) => open = Some(step),
                }
            }
            if news[0] {
                files.take(false);
            }
            if news[1] {
                files.take(true);
            }
            let steps = (news != [false; 2]).then(|| files.told());
            let open = open.map(|step| (step, files.outline(step).unwrap_or_default().into()));
            let mut inner = lock(&self.inner);
            if let Some(steps) = steps {
                inner.known.steps = steps.into();
                inner.known.pages = files.pages.clone().into();
                inner.known.whole = files.done[0];
                inner.known.rev += 1;
            }
            if open.is_some() {
                inner.known.open = open;
            }
            inner.news = true;
            let waker = inner.waker.clone();
            drop(inner);
            // The window may ask for something as it wakes.
            if let Some(waker) = waker {
                waker();
            }
        }
    }
}

impl Tape {
    pub fn new(session: &str, waker: Option<Waker>) -> Tape {
        let shared = Arc::<Shared>::default();
        lock(&shared.inner).waker = waker;
        Tape {
            session: session.into(),
            shared,
        }
    }

    pub fn add(&self, file: &File, at: u64, total: u64, bytes: Vec<u8>) {
        let dom = *file == File::Dom;
        self.shared.give(Job::Piece { dom, at, total, bytes });
    }

    /// It has no such file, or no more of it can be read.
    pub fn without(&self, file: &File) {
        self.shared.give(Job::Without {
            dom: *file == File::Dom,
        });
    }

    /// The file is asked for again.
    pub fn again(&self, file: &File) {
        self.shared.give(Job::Again {
            dom: *file == File::Dom,
        });
    }

    /// Reads the page of a step; `known` has it soon.
    pub fn open(&self, step: usize) {
        self.shared.give(Job::Page(step));
    }

    pub fn known(&self) -> Known {
        lock(&self.shared.inner).known.clone()
    }

    pub fn news(&self) -> bool {
        std::mem::take(&mut lock(&self.shared.inner).news)
    }

    /// Waits until all that came is read, for a test or a picture of the window.
    pub fn settle(&self) {
        while lock(&self.shared.inner).runs {
            std::thread::yield_now();
        }
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    pub const ACTIONS: &str = concat!(
        r##"{"seq":1,"offsetMs":0,"durationMs":0,"tool":"session_start","args":{},"ok":true}"##, "\n",
        r##"{"seq":2,"offsetMs":500,"durationMs":0,"tool":"agent-browser","args":{"command":"agent-browser open https://shop.example.com/"},"ok":true}"##, "\n",
        r##"{"seq":3,"offsetMs":2000,"durationMs":0,"tool":"agent-browser","args":{"command":"agent-browser fill '#pw' x"},"ok":true,"target":{"selector":"#pw","frameBox":{"x":10,"y":20,"width":30,"height":40}}}"##, "\n",
        r##"{"seq":4,"offsetMs":4000,"durationMs":0,"tool":"takeover","args":{"by":"ada"},"ok":true}"##, "\n",
        r##"{"seq":5,"offsetMs":6000,"durationMs":0,"tool":"handback","args":{"by":"ada"},"ok":true}"##, "\n",
        r##"{"seq":6,"offsetMs":8000,"durationMs":0,"tool":"agent-browser","args":{"command":"agent-browser click @e2"},"ok":true,"target":{"selector":"button"}}"##, "\n",
        r##"{"seq":7,"offse"##,
    );
    pub const DOM: &str = concat!(
        r##"{"seq":2,"offsetMs":900,"url":"https://shop.example.com/","title":"Linen & Co.","html":"<body><h1>Sign in</h1><label for=\"pw\">Password</label><input id=\"pw\" type=\"password\" value=\"hunter2\"><button>Go on</button></body>"}"##, "\n",
        r##"{"seq":6,"offsetMs":8100,"url":"https://shop.example.com/cart","title":"Cart","html":"<body><h1>Cart</h1></body>"}"##, "\n",
    );

    pub fn words(known: &Known) -> Vec<&str> {
        known.steps.iter().map(|s| s.line.words.as_str()).collect()
    }

    #[test]
    fn a_recording_is_read_as_its_pieces_come() {
        let tape = Tape::new("S1", None);
        let (actions, dom) = (ACTIONS.as_bytes(), DOM.as_bytes());
        let total = actions.len() as u64;
        // The second piece overtakes the first.
        tape.add(&File::Actions, 400, total, actions[400..].to_vec());
        tape.settle();
        assert!(tape.known().steps.is_empty());
        tape.add(&File::Actions, 0, total, actions[..400].to_vec());
        tape.settle();
        let known = tape.known();
        let expect = [
            "Started a fresh browser",
            "Opened shop.example.com",
            "Typed “x”",
            "You took over",
            "You handed back",
            "Clicked on the page",
        ];
        assert_eq!(words(&known), expect);
        assert!(known.whole && known.pages.is_empty());

        // Its pages give the steps their names.
        tape.add(&File::Dom, 0, dom.len() as u64, dom.to_vec());
        tape.settle();
        let known = tape.known();
        assert_eq!(known.steps[1].line.words, "Opened Linen & Co.");
        assert_eq!(known.steps[2].line.words, "Typed “x” into “Password”");
        assert_eq!(known.steps[5].line.words, "Clicked “Go on”");
        assert_eq!(known.steps.iter().map(|s| s.page).collect::<Vec<_>>(), [None, Some(0), Some(0), Some(0), Some(0), Some(0)]);

        tape.open(2);
        tape.settle();
        let (step, page) = tape.known().open.expect("the page");
        assert_eq!((step, page.rows.len(), &page.targets[..]), (2, 3, &[1][..]));
        assert!(!format!("{page:?}").contains("hunter2"));
    }

    #[test]
    fn a_file_that_broke_off_loses_no_line_when_it_is_read_again() {
        let tape = Tape::new("S1", None);
        tape.without(&File::Dom);
        let (all, total) = (ACTIONS.as_bytes(), ACTIONS.len() as u64);
        tape.add(&File::Actions, 0, total, all[..400].to_vec());
        tape.without(&File::Actions);
        tape.settle();
        assert!(tape.known().whole && tape.known().steps.len() < 6);
        tape.again(&File::Actions);
        tape.settle();
        assert!(!tape.known().whole);
        for at in [0, 200, 400, 600] {
            let end = if at == 600 { all.len() } else { at + 200 };
            tape.add(&File::Actions, at as u64, total, all[at..end].to_vec());
            tape.settle();
        }
        assert!(tape.known().whole);
        assert_eq!(tape.known().steps.len(), 6);
    }

    #[test]
    fn what_a_recording_lacks_leaves_the_rest_readable() {
        let tape = Tape::new("S1", None);
        tape.without(&File::Dom);
        tape.add(&File::Actions, 0, ACTIONS.len() as u64, ACTIONS.into());
        tape.open(1);
        tape.settle();
        assert_eq!(tape.known().steps.len(), 6);
        assert_eq!(tape.known().open.map(|(i, p)| (i, p.rows.len())), Some((1, 0)));
    }
}
