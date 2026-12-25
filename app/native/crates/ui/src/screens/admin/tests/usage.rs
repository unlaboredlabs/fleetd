//! Usage as a person reads it: what is asked, what the chart says, how the tables cut and open, and every state.

use link::calls::admin::What;
use rune::Key;

use super::*;

const COUNTS: &str = r#"{"messages":3,"orders":12,"agents":30,"agentMs":7200000,"merged":10,"approvals":2,"failed":1,"medianToMergeMs":3600000,"spendCents":1250,"computerMs":5400000,"tokens":TOKENS}"#;
const IDLE: &str = r#"{"messages":0,"orders":0,"agents":0,"agentMs":0,"merged":0,"approvals":0,"failed":0}"#;

fn tokens(runs: u32, value: f64) -> String {
    format!(r#"{{"runs":{runs},"runMs":3600000,"inputTokens":1000,"cacheReadTokens":8000,"cacheWriteTokens":500,"outputTokens":500,"valueUsd":{value},"estimated":false}}"#)
}

/// `days` days of two models, seven bots and a person; on the cloud with what its computers cost.
fn used(days: usize, cloud: bool) -> String {
    let counts = |value: f64| {
        let out = COUNTS.replace("TOKENS", &tokens(5, value));
        if cloud { out } else { out.replace(r#""spendCents":1250,"computerMs":5400000,"#, "") }
    };
    let day = |i: usize| {
        let spend = if cloud { r#""spendCents":100,"# } else { "" };
        format!(r#"{{"date":"2026-{:02}-{:02}","orders":1,"merged":1,"failed":0,"agentMs":60000,{spend}"tokens":{},"models":[{{"model":"opus","tokens":900,"valueUsd":2.5}},{{"model":"astra","tokens":100,"valueUsd":0.5}}]}}"#, 9 + i / 28, i % 28 + 1, tokens(1, 3.0))
    };
    let currency = if cloud { r#""currency":"usd","# } else { "" };
    let all: Vec<String> = (0..days).map(day).collect();
    let models = |k: f64| format!(
        r#"[{{"model":"opus","modelName":"Opus 5.6","company":"claude","tokens":{}}},{{"model":"astra","modelName":"GPT-6.3 Astra","company":"openai","tokens":{}}}]"#,
        tokens(4, 75.0 * k), tokens(1, 15.0 * k)
    );
    let bots: Vec<String> = (0..7).map(|i| format!(
        r#"{{"projectRef":{{"machineId":"m","projectId":"b{i}"}},"name":"Bot {i}","counts":{}}}"#, counts(10.0)
    )).collect();
    format!(
        r#"{{{currency}"since":"2026-09-01T00:00:00.000Z","until":"2026-10-01T00:00:00.000Z","countedSince":"2026-09-01T00:00:00.000Z",
        "now":{{"running":2,"queued":1,"waiting":0}},"total":{},"previous":{},"unattributed":{IDLE},
        "days":[{}],"members":[{{"person":{{"personId":"p1","name":"Sam Rivera"}},"role":"owner","counts":{}}}],
        "bots":[{}],"tokensPending":false,"models":{},"work":[{{"kind":"agent","tokens":{},"models":{}}}]}}"#,
        counts(90.0), counts(45.0), all.join(","), counts(90.0), bots.join(","), models(1.0), tokens(5, 90.0), models(1.0)
    )
}

fn open(cloud: bool) -> Window {
    let mut w = window(Page::Usage, "p1", cloud);
    hear(&mut w.rt.state, What::Usage, &used(30, cloud));
    w.frames();
    w
}

#[test]
fn the_period_is_read_once_and_kept() {
    let mut w = window(Page::Usage, "p1", true);
    let asked = w.asked();
    assert!(matches!(asked[..], [.., Ask::Period(30), Ask::Show(_)]), "{asked:?}");
    assert!(w.shown().contains("Reading usage"));
    hear(&mut w.rt.state, What::Usage, &used(30, true));
    w.frames();
    w.click("usage.period.7 days");
    assert!(matches!(w.asked()[..], [Ask::Period(7)]));
    let old = |w: &Window| w.rt.elements().iter().any(|e| e.busy);
    assert!(old(&w), "the 30 days step back while the 7 are read");
    hear(&mut w.rt.state, What::Usage, &used(7, true));
    w.frames();
    assert!(!old(&w));
    settings::show(&mut w.rt.state, Page::People);
    w.frames();
    w.asked();
    settings::show(&mut w.rt.state, Page::Usage);
    w.frames();
    assert!(matches!(w.asked()[0], Ask::Period(7)), "the next time too");
}

#[test]
fn the_chart_is_read_by_pointer_and_by_key() {
    let mut w = open(true);
    let shown = w.shown();
    for words in ["$90.00", "At API prices, not a bill", "Token value per day, by model"] {
        assert!(shown.contains(words), "{words} in {shown}");
    }
    let [x, y, wide, _] = w.rt.presented("usage.tokens").expect("a chart").0;
    w.rt.pointer_move(x + wide - 4.0, y + 60.0);
    w.frames();
    let shown = w.shown();
    assert!(shown.contains("Oct 2. All models $3.00, 10k. Opus 5.6 $2.50, 900. GPT-6.3 Astra"), "{shown}");
    assert!(w.there("usage.card"));
    w.rt.pointer_move(5.0, 5.0);
    w.frames();
    assert!(!w.there("usage.card"));

    w.click("usage.Tokens");
    assert!(w.shown().contains("Tokens per day, by model"));
    w.rt.focus_by_role("group", "Tokens per day, by model");
    w.press(Key::Home);
    assert!(w.shown().contains("Sep 1. All models"));
    w.press(Key::Right);
    assert!(w.shown().contains("Sep 2. All models"));
    w.press(Key::Escape);
    assert!(!w.there("usage.card") && w.there("usage.tokens"), "Escape closes the card alone");
}

#[test]
fn it_is_cut_four_ways() {
    let mut w = open(true);
    let shown = w.shown();
    assert!(shown.contains("By model: Opus 5.6 83%"), "{shown}");
    w.click("usage.By kind of work");
    assert!(!w.shown().contains("GPT-6.3 Astra"));
    w.click("usage.work.Agents");
    assert!(w.shown().contains("GPT-6.3 Astra"), "a kind opens onto its models");
    w.click("usage.By bot");
    assert!(w.shown().contains("Bot 4") && !w.shown().contains("Bot 6"));
    w.click("usage.all.By bot");
    assert!(w.shown().contains("Bot 6") && w.shown().contains("Show fewer"));
    w.click("usage.By person");
    let shown = w.shown();
    assert!(shown.contains("Sam Rivera") && !shown.contains("No one"), "{shown}");
    assert!(shown.contains("Cloud spend"));
}

#[test]
fn rows_of_no_bot_are_told_apart() {
    let mut w = window(Page::Usage, "p1", false);
    let row = |name: &str| format!(r#"{{"name":"{name}","counts":{}}},"#, COUNTS.replace("TOKENS", &tokens(1, 1.0)));
    let rows = ["Helpers", "Removed bots"].map(row).concat();
    hear(&mut w.rt.state, What::Usage, &used(30, false).replace(r#""bots":["#, &format!(r#""bots":[{rows}"#)));
    w.frames();
    w.click("usage.By bot");
    let shown = w.shown();
    assert!(shown.contains("Helpers") && shown.contains("Removed bots"), "{shown}");
    let ends = |name: &str| w.rt.elements().iter().filter(|e| e.key.as_deref().is_some_and(|k| k.ends_with(name))).count();
    assert_eq!([ends("/Helpers"), ends("/Removed bots"), ends("/removed")], [1, 1, 0]);
}

#[test]
fn a_workspace_of_ones_own_has_hours_and_no_cloud_spend() {
    let w = open(false);
    let shown = w.shown();
    assert!(!shown.contains("Cloud spend") && shown.contains("Agent hours per day"), "{shown}");
    assert!(!shown.contains("Slowest sections"), "nobody said how slow it is");
}

#[test]
fn past_a_month_it_is_by_week() {
    let mut w = open(true);
    hear(&mut w.rt.state, What::Usage, &used(90, true));
    w.frames();
    let shown = w.shown();
    assert!(shown.contains("Token value per week, by model") && shown.contains("Orders and merges per week"));
}

#[test]
fn the_slowest_say_what_they_waited_for() {
    let mut w = open(false);
    hear(&mut w.rt.state, What::Slow, r#"{"budgetMs":500,"since":"2026-10-01T00:00:00.000Z","slowest":[
        {"what":"call","name":"artifact_list","at":"2026-10-01T00:00:00.000Z","ms":1240,"rid":"r1","waits":{"db":1180,"git":2,"other":60},"steps":[{"kind":"db","what":"read artifacts"}]},
        {"what":"section","name":"settings.bot.repos","at":"2026-10-01T00:00:00.000Z","ms":860,"calls":[{"tool":"project_settings_get","ms":790}]}]}"#);
    w.frames();
    let shown = w.shown();
    for words in [
        "Database 1.2 s (read artifacts), Its own work 60 ms",
        "Bot settings › Repos",
        "Waited for project_settings_get 790 ms",
    ] {
        assert!(shown.contains(words), "{words} in {shown}");
    }
    hear(&mut w.rt.state, What::Slow, r#"{"budgetMs":500,"since":"2026-10-01T00:00:00.000Z","slowest":[]}"#);
    w.frames();
    assert!(w.shown().contains("Nothing took 500 ms or more yet."));
}

#[test]
fn it_says_why_there_is_nothing() {
    let mut w = window(Page::Usage, "p1", true);
    let why = Trouble { message: "The workspace is busy.".into(), ..Trouble::default() };
    w.rt.state.apply(Event::Heard(calls::Heard::Admin(told(What::Usage, Err(why.clone())).expect("said"))));
    w.frames();
    assert!(w.shown().contains("The workspace is busy."));
    hear(&mut w.rt.state, What::Usage, &used(30, true));
    w.rt.state.apply(Event::Heard(calls::Heard::Admin(told(What::Usage, Err(why)).expect("said"))));
    w.frames();
    let shown = w.shown();
    assert!(shown.contains("The workspace is busy.") && shown.contains("$90.00"), "what it last said stays");
}

#[test]
fn its_width_is_what_the_frame_gives_it() {
    for (window, wide) in [((1180.0, 820.0), 694.0), ((820.0, 700.0), 538.0), ((1440.0, 900.0), 694.0)] {
        let mut w = sized(Page::Usage, "p1", true, window);
        hear(&mut w.rt.state, What::Usage, &used(30, true));
        w.frames();
        let of = |key: &str| w.rt.presented(key).expect("drawn").0;
        assert_eq!(of("usage.lead")[2].round(), wide, "{window:?}");
        assert_eq!(of("usage.tokens")[2].round(), wide, "{window:?}");
    }
}
