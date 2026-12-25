//! Insights: what the workspace's fixed rules found, strongest first, each with its numbers and its steps.

use link::calls::time::{Finding, Fired, Number};
use rune::{Cx, El, col, el, row, text};

use super::format::{dur, plural};
use super::words::capital;
use super::{Steps, note};
use crate::State as App;
use crate::kit::{self, Kind, button};
use crate::screens::factory::{OFFLINE, away, why};
use crate::theme::{self, Theme, radius};

/// "noEdit" → "no edit", "totalMs" → "total".
fn named(name: &str) -> String {
    let name = name
        .strip_suffix("Ms")
        .or(name.strip_suffix("_ms"))
        .unwrap_or(name);
    let mut out = String::with_capacity(name.len() + 4);
    for c in name.chars() {
        match c {
            '_' => out.push(' '),
            c if c.is_uppercase() => {
                out.push(' ');
                out.extend(c.to_lowercase());
            }
            c => out.push(c),
        }
    }
    out.trim().into()
}

fn figure(n: &Number) -> String {
    const TIMES: [&str; 8] = [
        "total", "p50", "p90", "max", "excess", "dur", "wait", "longest",
    ];
    let name = n.name.to_lowercase();
    if n.value != 0 && (name.ends_with("ms") || TIMES.contains(&name.as_str())) {
        dur(n.value)
    } else {
        n.value.to_string()
    }
}

/// "runs 22 → 9 · total 51m → 19m".
fn compared(now: &[Number], before: &[Number]) -> String {
    let one = |n: &Number| {
        let was = before.iter().find(|b| b.name == n.name);
        format!(
            "{} {} → {}",
            named(&n.name),
            was.map_or("0".into(), figure),
            figure(n)
        )
    };
    now.iter().take(3).map(one).collect::<Vec<_>>().join(" · ")
}

fn one(cx: &Cx<App>, i: usize, f: &Finding, wide: f32) -> El {
    let t = theme::of(cx);
    let quiet = |words: String| text(words).font(theme::xs()).color(t.quiet).wrap();
    let fired = match f.fired {
        Some(Fired::Now) => Some("new this period"),
        Some(Fired::Before) => Some("only in the period before"),
        _ => None,
    };
    let title = capital(&f.message);
    let steps = Steps {
        title: title.replace('`', ""),
        rule: Some(f.rule.clone()),
        ids: f.steps.clone(),
        before: f.fired == Some(Fired::Before),
        ..Steps::default()
    };
    let n = f.steps.len() as u32;
    let label = match n {
        0 => "Show steps".to_string(),
        n => format!("Show {}", plural(n, "step")),
    };
    let show = button(
        cx,
        format!("time.finding/{i}"),
        label,
        Kind::Ghost,
        move |s: &mut App| {
            super::light(s, steps.clone());
        },
    )
    .disabled(n == 0 && f.fired == Some(Fired::Before))
    .build();
    let narrow = wide < 560.0;
    let room = if narrow { wide - 48.0 } else { wide - 200.0 };
    let body = col()
        .gap(2.0)
        .w(room)
        .child(kit::said(t, &title, theme::md(), t.text).wrap().max_w(room))
        .children(
            f.before
                .as_ref()
                .map(|b| quiet(compared(&f.numbers, b)).max_w(room)),
        )
        .children(fired.map(|w| quiet(w.into())));
    let number = text((i + 1).to_string())
        .font(theme::sm().mono())
        .color(t.quiet);
    let (under, beside) = match narrow {
        true => (Some(row().ml(-12.0).child(show)), None),
        false => (None, Some(show)),
    };
    // The number stands at the first line, however many follow it.
    let body = row()
        .items_start()
        .gap(12.0)
        .child(row().w(20.0).pt(1.0).justify_end().child(number))
        .child(body.children(under));
    row()
        .key(format!("time.found/{i}"))
        .role("listitem")
        .w_full()
        .items_center()
        .padding(8.0)
        .radius(radius::SM)
        .hover(t.hover)
        .child(body)
        .child(el().grow(1.0))
        .children(beside)
}

fn loading(t: &Theme, wide: f32) -> El {
    let words = "Asking the workspace for findings in this period…";
    let bones = [0.82, 0.68, 0.56].map(|share| {
        let bone = el()
            .size((wide - 48.0) * share, 14.0)
            .radius(radius::XS)
            .fill(t.hover);
        row().h(40.0).pl(40.0).items_center().child(bone)
    });
    col()
        .key("time.asking")
        .role("status")
        .w_full()
        .gap(8.0)
        .child(
            text(words)
                .font(theme::xs())
                .color(t.quiet)
                .wrap()
                .max_w(wide),
        )
        .children(bones)
}

pub fn view(s: &App, cx: &Cx<App>, wide: f32) -> El {
    let t = theme::of(cx);
    let held = s.screens.time.found();
    let Some(found) = held.and_then(|h| h.data.as_ref()) else {
        if away(s) {
            return note(t, None, OFFLINE);
        }
        return match held.and_then(|h| h.error.as_ref()) {
            Some(e) => note(t, Some("The workspace couldn’t answer"), why(e))
                .role("alert")
                .child(super::bar::again(cx)),
            None => loading(t, wide),
        };
    };
    if found.findings.is_empty() {
        let words = "None of the workspace’s rules fired for this period: no repeated test runs, slow checks on the \
                     critical path, long waits on you or agents held at the agent limit.";
        return note(t, Some("Nothing stands out"), words);
    }
    let mut intro = "Found by fixed rules over the recorded steps, never by an AI model. Each one shows the numbers that \
                     set it off."
        .to_string();
    let role = s.screens.time.show.as_ref().map(|s| &s.want.role);
    if role.is_some_and(|r| r.is_some() && *r != found.role) {
        intro += " They cover every role: this workspace can’t narrow them to the one picked yet.";
    }
    col()
        .w_full()
        .gap(8.0)
        .child(
            text(intro)
                .font(theme::xs())
                .color(t.quiet)
                .wrap()
                .max_w(wide),
        )
        .child(
            col()
                .role("list")
                .w_full()
                .children(found.findings.iter().enumerate().map(|(i, f)| one(cx, i, f, wide))),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_beside_the_period_before() {
        let n = |name: &str, value| Number {
            name: name.into(),
            value,
        };
        let now = [
            n("runs", 9),
            n("totalMs", 1_140_000),
            n("noEdit", 0),
            n("max", 1),
        ];
        let before = [n("runs", 22), n("totalMs", 3_060_000)];
        assert_eq!(
            compared(&now, &before),
            "runs 22 → 9 · total 51m → 19m · no edit 0 → 0"
        );
    }
}
