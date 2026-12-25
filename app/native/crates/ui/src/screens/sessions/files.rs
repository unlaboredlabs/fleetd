//! What an ended screen's browser downloaded, for the day its computer keeps it: sent to the chat from here.

use link::calls::screens::{Act, Download, Session};
use rune::{Cx, El, ScrollSpec, Tx, col, row, text};

use super::model::Stands;
use super::wall::digits;
use super::{act, now};
use crate::State as App;
use crate::icons::{self, icon};
use crate::kit::{self, button};
use crate::theme::{self, Weight};

/// How long its computer keeps them after its end.
const KEPT: i64 = 24 * 60 * 60_000;

/// Its rows: how high each is, and how many show before they scroll.
const ROW: f32 = 20.0;
const MOST: usize = 5;

/// How high `view` is.
pub(super) fn high(s: &App, x: &Session) -> f32 {
    match unsent(s, x).len() {
        0 => 0.0,
        n => 21.0 + rows(n),
    }
}

fn rows(n: usize) -> f32 {
    // Half of the next one says that there are more.
    let shown = if n > MOST { MOST as f32 + 0.5 } else { n as f32 };
    shown * (ROW + 2.0) - 2.0
}

/// The name a file has in the chat: letters and digits, dots, dashes, underscores and spaces.
fn safe(name: &str) -> String {
    let keeps = |c: char| if c.is_alphanumeric() || ".-_ ".contains(c) { c } else { '_' };
    let kept: String = name.chars().map(keeps).collect();
    let kept: String = kept.trim().trim_start_matches('.').chars().take(100).collect();
    if kept.is_empty() { "file".into() } else { kept }
}

/// Whether the chat has it under this name, maybe with an ending of its type after it.
fn is(there: &str, name: &str) -> bool {
    let safe = safe(name);
    there == name || there.strip_prefix(safe.as_str()).is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
}

/// Those the chat doesn't have, as far back as it is read here.
fn unsent<'a>(s: &'a App, x: &'a Session) -> Vec<&'a Download> {
    if Stands::of(x).is_live() || x.ended.is_some_and(|at| now(s) - at.0 >= KEPT) {
        return Vec::new();
    }
    let chat = if s.open.as_ref() == Some(&x.bot) { &s.messages[..] } else { &[] };
    let names = || {
        let since = chat.iter().filter(|m| m.at >= x.started.0);
        since.flat_map(|m| m.files.iter().map(|f| &f.name).chain(m.images.iter().map(|i| &i.name)))
    };
    x.downloads.iter().filter(|d| !names().any(|there| is(there, &d.name))).collect()
}

/// One row each: its name, its size, and Send to chat.
pub(super) fn view(s: &App, cx: &Cx<App>, x: &Session) -> Option<El> {
    let t = theme::of(cx);
    let me = &s.screens.sessions;
    let rows = unsent(s, x).into_iter().map(|d| {
        let send = Act::SendDownload { session: x.id.clone(), name: d.name.clone() };
        // It leaves the list once its message is in the chat; until then it says that it went.
        let gone = me.gone.contains(&send);
        let busy = me.doing.contains(&send);
        let word = if gone { "Sent" } else { "Send to chat" };
        let key = format!("download.{}", d.name);
        let press = move |s: &mut App, _: &mut Tx| act(s, send.clone());
        row()
            .w_full()
            .h(ROW)
            .gap(8.0)
            .items_center()
            .role("listitem")
            .child(icon(&icons::FILE_TEXT, 14.0, t.quiet))
            .child(text(d.name.clone()).font(theme::xs().medium()).color(t.text).truncate().help_when_truncated(d.name.clone()).shrink().min_w(0.0))
            .child(text(crate::screens::files::size(d.bytes)).font(digits(theme::xs())).color(t.quiet))
            .child(rune::el().grow(1.0))
            .child(button(cx, key, word, kit::Kind::Link, press).busy(busy).disabled(gone).build())
    });
    let rows: Vec<_> = rows.collect();
    (!rows.is_empty()).then(|| {
        let line = rune::el().w_full().h(1.0).fill(t.hairline);
        let high = self::rows(rows.len());
        let list = col().w_full().gap(2.0).px(16.0).children(rows);
        let list = col().key("downloads").w_full().h(high).mt(8.0).mb(12.0).scroll(ScrollSpec { stick_bottom: false }).child(list);
        col().w_full().role("list").label("Downloaded on this screen").child(line).child(list)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_is_known_by_the_name_the_chat_gave_it() {
        assert_eq!(safe("report (1).pdf"), "report _1_.pdf");
        assert_eq!(safe("../übersicht"), "_übersicht");
        assert_eq!(safe(" .. "), "file");
        assert!(is("report _1_.pdf", "report (1).pdf") && is("export.csv", "export"));
        assert!(!is("exported.csv", "export") && !is("report.pdf", "report (1).pdf"));
    }
}
