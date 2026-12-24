//! The blocks of a report in a real window: read with the pointer and the keys, sorted, switched, copied.

use std::cell::Cell;
use std::sync::Arc;

use rune::{Env, Key, KeyEvent, Mods, Runtime};
use ui::State;
use ui::screens::blocks;

const REPORT: &str = r#"# Orders

```chart
{"type": "bar", "title": "Refunds", "unit": "%", "x": ["Late", "Lost", "Size"], "series": [{"name": "Share", "values": [22, 9, 34]}]}
```

```chart
{"type": "line", "title": "A day", "x": ["2026-10-01", "2026-10-02"], "series": [{"name": "Web", "values": [1204, 1310]}, {"name": "App", "values": [12, 14]}]}
```

```heatmap
{"rows": ["Mon", "Tue"], "columns": ["Early", "Late"], "values": [[1, 2], [3, 4]]}
```

```chart
{"type": "line", "title": "Broken", "x": ["Mon", "Tue"], "series": [{"name": "Web", "values": [412]}]}
```

```checks
[]
```
"#;

fn view(s: &State, cx: &mut rune::Cx<State>) -> rune::El {
    blocks::document(s, cx, "r", &Arc::from(REPORT), cx.window_size().0)
}

fn window() -> Runtime<State> {
    let mut rt = Runtime::new(
        State::default(),
        view,
        (720.0, 1800.0),
        Env::new(false, 1.0),
    );
    settle(&mut rt);
    rt
}

fn settle(rt: &mut Runtime<State>) {
    thread_local!(static NOW: Cell<f64> = const { Cell::new(0.0) });
    for _ in 0..3 {
        NOW.set(NOW.get() + 1.0);
        rt.frame(NOW.get());
    }
}

fn rect(rt: &Runtime<State>, key: &str) -> [f32; 4] {
    rt.presented(key).unwrap_or_else(|| panic!("no {key}")).0
}

fn press(rt: &mut Runtime<State>, key: &str) {
    let [x, y, w, h] = rect(rt, key);
    rt.pointer_down(x + w / 2.0, y + h / 2.0);
    rt.pointer_up(x + w / 2.0, y + h / 2.0);
    settle(rt);
}

fn key(rt: &mut Runtime<State>, key: Key) {
    rt.key(KeyEvent {
        key,
        mods: Mods::default(),
    });
    settle(rt);
}

/// What the readout says.
fn said(rt: &Runtime<State>) -> Option<String> {
    let status = rt
        .elements()
        .into_iter()
        .find(|e| e.role == "status" && !e.exiting);
    status.and_then(|e| e.label)
}

/// A table's words, a line each.
fn lines(rt: &Runtime<State>, table: &str) -> Vec<String> {
    let [x, y, w, h] = rect(rt, table);
    let inside = |r: [f32; 4]| r[0] >= x - 1.0 && r[0] < x + w && r[1] >= y - 1.0 && r[1] < y + h;
    let mut words: Vec<(i32, i32, String)> = rt
        .elements()
        .into_iter()
        .filter(|e| inside(e.rect) && e.opacity > 0.5)
        .filter_map(|e| Some(((e.rect[1] / 8.0) as i32, e.rect[0] as i32, e.text?)))
        .collect();
    words.sort();
    let mut out: Vec<(i32, String)> = Vec::new();
    for (y, _, w) in words {
        match out.last_mut() {
            Some((at, line)) if y - *at <= 1 => *line = format!("{line} {w}"),
            _ => out.push((y, w)),
        }
    }
    out.into_iter().map(|(_, l)| l).collect()
}

#[test]
fn the_pointer_reads_a_chart_and_lets_go_of_it() {
    let mut rt = window();
    let [x, y, w, h] = rect(&rt, "r.1./plot");
    rt.pointer_move(x + w * 0.9, y + h / 2.0);
    settle(&mut rt);
    assert_eq!(said(&rt).as_deref(), Some("Size, 34%"));
    assert!(rt.presented("r.1./said").is_some());
    rt.pointer_move(x + w * 0.9, y + h + 60.0);
    settle(&mut rt);
    assert_eq!(said(&rt), None);
}

#[test]
fn the_keys_read_a_chart_and_a_heatmap() {
    let mut rt = window();
    rt.update(|_, tx| tx.focus("r.2./plot", true));
    settle(&mut rt);
    let day = said(&rt).expect("the last day");
    assert!(day.contains("Web 1,310") && day.contains("App 14"), "{day}");
    key(&mut rt, Key::Left);
    assert!(said(&rt).unwrap().contains("Web 1,204"));
    key(&mut rt, Key::Escape);
    assert_eq!(said(&rt), None);

    rt.update(|_, tx| tx.focus("r.3./plot", true));
    settle(&mut rt);
    assert_eq!(said(&rt).as_deref(), Some("Mon · Early, 1"));
    key(&mut rt, Key::Down);
    key(&mut rt, Key::End);
    assert_eq!(said(&rt).as_deref(), Some("Tue · Late, 4"));
}

#[test]
fn a_chart_turns_into_its_table_which_sorts_and_copies() {
    let mut rt = window();
    press(&mut rt, "r.1./view/table");
    assert!(rt.presented("r.1./plot").is_none());
    let table = "r.1./table";
    assert_eq!(lines(&rt, table)[1..], ["Late 22%", "Lost 9%", "Size 34%"]);
    press(&mut rt, "r.1./by1");
    assert_eq!(lines(&rt, table)[1..], ["Size 34%", "Late 22%", "Lost 9%"]);
    press(&mut rt, "r.1./by1");
    assert_eq!(lines(&rt, table)[1..], ["Lost 9%", "Late 22%", "Size 34%"]);
    press(&mut rt, "r.1./by1");
    assert_eq!(lines(&rt, table)[1..], ["Late 22%", "Lost 9%", "Size 34%"]);

    // From the first cell to the last, as a sheet takes it.
    let [x, y, w, h] = rect(&rt, table);
    let line = h / 4.0;
    rt.pointer_down(x + 1.0, y + line * 1.5);
    rt.pointer_move(x + w / 2.0, y + line * 2.5);
    rt.pointer_move(x + w - 1.0, y + line * 3.5);
    rt.pointer_up(x + w - 1.0, y + line * 3.5);
    settle(&mut rt);
    assert_eq!(
        rt.selected_text().as_deref(),
        Some("Late\t22%\nLost\t9%\nSize\t34%")
    );

    press(&mut rt, "r.1./view/chart");
    assert!(rt.presented("r.1./plot").is_some());
}

#[test]
fn a_broken_block_says_why_over_what_it_held() {
    let rt = window();
    let texts: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
    let has = |s: &str| texts.iter().any(|t| t.contains(s));
    assert!(
        has("Couldn't draw this chart: series \"Web\" has 1 value for 2 x labels."),
        "{texts:#?}"
    );
    assert!(has("412"));
    assert!(has("Couldn't draw these checks: items is empty."));
}

/// A table of words wraps them and stays in the page; one of many columns keeps them whole and scrolls to its last.
#[test]
fn a_table_too_wide_for_the_page_scrolls_and_one_of_words_wraps() {
    fn view(s: &State, cx: &mut rune::Cx<State>) -> rune::El {
        let row = |cell: &str, n| format!("|{}\n", format!(" {cell} |").repeat(n));
        let table = |cell: &str, n| row("Memory", n) + &row("---", n) + &row(cell, n);
        let long =
            "A sentence that alone is longer than half of this page is wide, twice over and more.";
        let words = table(long, 2) + "\n" + &table("1,024.5 MB", 12);
        blocks::document(s, cx, "t", &words.into(), 500.0)
    }
    let mut rt = Runtime::new(State::default(), view, (500.0, 600.0), Env::new(false, 1.0));
    settle(&mut rt);
    let most = ["t.0.", "t.1."].map(|key| rt.scroll_max_f64(key).expect(key).0);
    assert!(most[0] == 0.0 && most[1] > 100.0, "{most:?}");
}
