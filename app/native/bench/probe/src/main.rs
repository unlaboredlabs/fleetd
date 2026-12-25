//! Watches an app's window from outside, as a person sees it, so today's app and this one are measured the same way:
//! it starts the program, reads the X server's picture of the window whenever the server says it changed, and presses
//! real keys and turns a real wheel. Nothing in the program helps it.
//!
//! `probe [start] [click:<x>,<y>] [open:<press>:<name>] [beside:<x>,<y>:<name>[:<n>]] [turn:<name>[:<n>]]
//! [over:<y>:<name>] [drag:<x>,<y>:<name>] [end] [rest] [keys] [search:<letter>:<words>:<area>] [scroll]
//! [scroll:<x>,<y>:<for s>] [down] [wheel:<x>,<y>:<name>] [up:<x>,<y>:<name>]
//! [watch:<from s>:<for s>:<name>] -- <program> <args…>`, one JSON line out:
//! - start: ms from starting the program to the first picture that isn't one colour, and to the first whose chat (the
//!   middle of the window) is the settled one, so half a chat or a wrong font doesn't count;
//! - click:<x>,<y>: opens a chat in the list before the parts below;
//! - open:<press>:<name>: presses `<x>,<y>`, `ctrl+<letter>` or a letter alone: ms until something moved, and until the middle of the
//!   window is as it stays, with the processor time that took;
//! - beside:<x>,<y>:<name>: the same beside the chat, where agents' marks always move: ms until the whole window shows
//!   what it settles on, but for such marks, which change no more than `n` pixels;
//! - end: turns the wheel to the chat's newest end;
//! - rest: 10 s after that, for 10 s with nothing touched: memory (PSS, RSS), processor time, times a thread woke,
//!   pictures drawn;
//! - keys: 100 letters 60 ms apart into the box at the bottom, each from the press to the picture with the letter;
//! - search:<letter>:<words>:<x>,<y>,<w>,<h>: opens a search with Ctrl and the letter and types the words 400 ms apart:
//!   until it is open, and from each press to the letter and to the last change of what was found. Only that area, with
//!   the search and its list, is watched, as other parts of the window move by themselves. Words without narrow letters;
//! - scroll: 4 s of wheel turns, 16 ms apart, back through the chat: pictures a second, the longest wait, processor time;
//! - scroll:<x>,<y>:<for s>: the same down a list under that point, and the memory it has then;
//! - down: the same downwards where the last click was, for a page that opens at its top;
//! - wheel: the same as scroll, down, over that spot, after `rest`; `up` is the other way;
//! - turn:<name>[:<n>]: the same down and up a page, n turns of the wheel each way (30, half a second). A page that
//!   comes to its end stands still until the wheel turns back, and that counts as a wait: give a short one fewer;
//! - over:<y>:<name>: the same while the pointer moves over the page at that height, 7 pixels every 16 ms;
//! - drag:<x>,<y>:<name>: the same while what is there (a panel's edge) is dragged 150 pixels to the left and back;
//! - watch: the same without touching anything, for an answer that arrives.
//!
//! Linux with an X server only (Xvfb in CI). `BENCH_SHOT=<file>` keeps the last picture as a PPM; `BENCH_BOX` is
//! how far above the window's bottom the box to write in is clicked.

#[cfg(target_os = "linux")]
mod x11;

#[cfg(target_os = "linux")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    x11::main()
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!(
        "the probe watches an X server; on a Mac the bench window's own marks are read (bench/README.md)"
    );
    std::process::exit(2);
}
