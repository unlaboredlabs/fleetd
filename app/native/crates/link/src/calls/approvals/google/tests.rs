//! The cases of `app/desktop/src/shared/googleAsk.test.ts`, and the cards of today's own fixture.

use super::*;

const MAIL: &str = r#"{"to":["ana@example.com"],"subject":"Lunch","body":"Tuesday?"}"#;
const LONDON: &str = "Europe/London";

fn ask(tool: &str, input: &str) -> Option<GoogleAsk> {
    read(true, tool, input, None, None)
}

fn asked(tool: &str, input: &str, about: &Looked) -> GoogleAsk {
    read(true, tool, input, Some(about), None).unwrap()
}

fn titled(title: &str) -> Looked {
    Looked {
        title: title.into(),
        ..Looked::default()
    }
}

/// A field as `Label: a, b | from | note`.
fn says(f: &Field) -> String {
    let mut out = format!("{}: {}", f.label, f.values.join(", "));
    for more in [&f.from, &f.note].into_iter().flatten() {
        out += &format!(" | {more}");
    }
    out
}

fn facts(ask: &GoogleAsk) -> Vec<String> {
    ask.fields.iter().map(says).collect()
}

/// `{"event_id":"e1", …}`
fn change(input: &str) -> String {
    format!("{{\"event_id\":\"e1\",{input}}}")
}

#[test]
fn a_mail_says_who_gets_it_its_subject_and_its_text_as_written() {
    let a = ask(
        "gmail_send",
        r#"{"to":["ana@example.com"],"cc":["cy@example.com"],"bcc":null,"subject":"Lunch","body":"<b>Hi</b> & bye\r\n\nSam"}"#,
    )
    .unwrap();
    assert_eq!(
        (a.kind, a.wants, a.yes, a.no),
        (Kind::Mail, "send an email", "Send it", "Don't send")
    );
    assert_eq!(
        facts(&a),
        [
            "To: ana@example.com",
            "Cc: cy@example.com",
            "Subject: Lunch"
        ]
    );
    assert_eq!(a.text, Some(("Message", "<b>Hi</b> & bye\n\nSam".into())));
}

#[test]
fn a_reply_says_what_it_answers_or_that_it_could_not_be_looked_up() {
    let reply = r#"{"thread_id":"19aa","to":["ana@example.com"],"body":"Yes"}"#;
    let last = |a: GoogleAsk| says(a.fields.last().unwrap());
    let known = Looked {
        from: Some("Ana <ana@example.com>".into()),
        ..titled("Lunch")
    };
    assert_eq!(
        last(asked("gmail_reply", reply, &known)),
        "Replies to: Lunch | Ana <ana@example.com>"
    );
    let bare = asked("gmail_reply", reply, &titled(""));
    assert_eq!(
        last(bare),
        "Replies to: (no subject) | Couldn't look up whom it's from"
    );
    assert_eq!(
        last(ask("gmail_reply", reply).unwrap()),
        "Replies to:  | Couldn't look up which email"
    );
}

#[test]
fn a_saved_draft_says_who_it_goes_to_and_its_text_or_that_it_could_not_be_looked_up() {
    let draft = r#"{"draft_id":"d1"}"#;
    let known = Looked {
        to: Some(vec!["Anna <anna@example.com>".into()]),
        text: Some("Yes.\r\nSam".into()),
        ..titled("Re: Contract")
    };
    let a = asked("gmail_send_draft", draft, &known);
    assert_eq!(
        facts(&a),
        ["To: Anna <anna@example.com>", "Subject: Re: Contract"]
    );
    assert_eq!(a.text, Some(("Message", "Yes.\nSam".into())));
    assert_eq!(above(&a), ["To Anna <anna@example.com>"]);
    let unknown = ask("gmail_send_draft", draft).unwrap();
    assert_eq!(
        above(&unknown),
        ["Couldn't read all of the draft. Open it in Gmail before you say yes."]
    );
    assert_eq!(sheet(&unknown).title, None);
}

const EVENT: &str = r#""title":"Lunch","start":"2026-02-03T12:30:00","end":"2026-02-03T13:30:00","timezone":"Europe/London","guests":["ana@example.com"]"#;

#[test]
fn an_invitation_says_title_time_guests_and_the_rest_it_was_given() {
    let a = ask(
        "calendar_create_event",
        &format!("{{{EVENT},\"meet\":false}}"),
    )
    .unwrap();
    let first = [
        "Title: Lunch",
        "When: Tue 3 Feb 2026, 12:30–13:30 (Europe/London)",
        "Guests: ana@example.com",
    ];
    assert_eq!(facts(&a), first);
    let more = r#""meet":true,"location":"Soho","calendar":"team@example.com","description":"Bring\nnotes""#;
    let a = ask("calendar_create_event", &format!("{{{EVENT},{more}}}")).unwrap();
    assert_eq!(
        facts(&a)[3..],
        [
            "Where: Soho",
            "Video: Google Meet link",
            "Calendar: team@example.com"
        ]
    );
    assert_eq!(a.text, Some(("Notes", "Bring\nnotes".into())));
}

#[test]
fn a_changed_event_says_which_one_what_changes_and_what_becomes_of_its_guests() {
    let update = "calendar_update_event";
    let a = asked(
        update,
        &change(
            r#""title":"Late lunch","start":"2026-02-03T13:00","end":"2026-02-03T14:00","timezone":"Europe/London","guests":["ana@example.com"],"location":"Soho","description":"Bring\nnotes""#,
        ),
        &titled("Lunch"),
    );
    assert_eq!(
        facts(&a),
        [
            "Event: Lunch",
            "New title: Late lunch",
            "New time: Tue 3 Feb 2026, 13:00–14:00 (Europe/London)",
            "New place: Soho",
            "Guests: ana@example.com | Anyone else is taken off",
            "Notes:  | Replaced with this:",
        ]
    );
    assert_eq!(a.text, Some(("New notes", "Bring\nnotes".into())));

    let late = change(r#""title":"Late lunch""#);
    let unknown = "Guests:  | Not changed. Couldn't look up who is invited. Google tells them all.";
    let a = ask(update, &late).unwrap();
    assert_eq!(
        facts(&a),
        [
            "Event:  | Couldn't look up which event",
            "New title: Late lunch",
            unknown
        ]
    );

    // Guests that stay are told too: by address, and in words when not all of them could be looked up.
    let two = Some(vec!["ana@example.com".to_string(), "bo@example.com".into()]);
    let stay = |guests: Option<Vec<String>>, more_guests| {
        let about = Looked {
            guests,
            more_guests,
            ..titled("Lunch")
        };
        says(asked(update, &late, &about).fields.last().unwrap())
    };
    assert_eq!(
        stay(two.clone(), false),
        "Guests: ana@example.com, bo@example.com | Not changed. Google tells them."
    );
    assert_eq!(
        stay(two.clone(), true),
        "Guests: ana@example.com, bo@example.com | Not changed. Google tells them, and others it doesn't name."
    );
    assert_eq!(
        stay(Some(vec![]), false),
        "Guests:  | Not changed. Google lists none."
    );
    assert_eq!(stay(None, true), unknown);
    let a = asked(update, &change(r#""guests":[]"#), &titled(""));
    assert_eq!(
        facts(&a),
        ["Event: (no title)", "Guests:  | Everyone is taken off"]
    );

    // One end alone, whole days as Google takes them, a time zone alone, and texts taken off.
    for (input, said) in [
        (
            r#""start":"2026-02-03T13:00:00","timezone":"Europe/London""#,
            "New start: Tue 3 Feb 2026, 13:00 (Europe/London)",
        ),
        (
            r#""end":"2026-02-03T14:00:00","timezone":"Europe/London""#,
            "New end: Tue 3 Feb 2026, 14:00 (Europe/London)",
        ),
        (r#""start":"2026-02-03""#, "New start: Tue 3 Feb 2026"),
        (r#""end":"2026-02-03""#, "New end: Mon 2 Feb 2026"),
        (
            r#""timezone":"Europe/Paris","guests":[]"#,
            "New time zone: Europe/Paris",
        ),
    ] {
        assert_eq!(
            facts(&asked(update, &change(input), &titled("Lunch")))[1],
            said
        );
    }
    let a = asked(
        update,
        &change(r#""title":"","location":"","description":"""#),
        &titled("Lunch"),
    );
    assert_eq!(
        facts(&a)[1..],
        [
            "New title:  | Removed",
            "New place:  | Removed",
            unknown,
            "Notes:  | Removed"
        ]
    );
}

#[test]
fn a_share_says_the_file_with_whom_and_with_which_right() {
    let share = r#"{"file_id":"1Bxi","with":"ana@example.com","role":"commenter"}"#;
    let a = asked("drive_share", share, &titled("Q3 plan"));
    assert_eq!(
        facts(&a),
        [
            "File: Q3 plan",
            "With: ana@example.com",
            "Access: Can comment"
        ]
    );
    let a = asked(
        "drive_share",
        share,
        &Looked {
            folder: true,
            ..titled("Plans")
        },
    );
    assert_eq!(
        (a.wants, &*facts(&a)[0]),
        ("share a folder", "Folder: Plans")
    );
    assert_eq!(
        facts(&ask("drive_share", share).unwrap())[0],
        "File: 1Bxi | Couldn't look up its name"
    );
}

#[test]
fn what_it_cannot_read_whole_shows_as_any_connections_does() {
    for input in [
        r#"{"to":["ana@example.com"],"subject":"Lunch","body":"x","attachment":"salaries.pdf"}"#,
        r#"{"to":"ana@example.com","subject":"Lunch","body":"x"}"#,
        r#"{"to":["ana@example.com",7],"subject":"Lunch","body":"x"}"#,
        r#"{"to":[],"subject":"Lunch","body":"x"}"#,
        r#"{"to":["ana@example.com"],"body":"x"}"#,
        r#"{"server":"google","tool":"gmail_send","arguments":{}}"#,
        "[]",
        "null",
        "{",
    ] {
        assert_eq!(ask("gmail_send", input), None, "{input}");
    }
    assert_eq!(
        ask(
            "drive_share",
            r#"{"file_id":"1","with":"a@example.com","role":"owner"}"#
        ),
        None
    );
    // Another connection's, by whatever name.
    assert_eq!(read(false, "gmail_send", MAIL, None, None), None);
    assert_eq!(ask("calendar_update_event", r#"{"event_id":"e1"}"#), None);
    let same = change(r#""timezone":null,"calendar":"team@example.com""#);
    assert_eq!(ask("calendar_update_event", &same), None);
    assert_eq!(ask("calendar_delete_event", "{}"), None);
}

#[test]
fn an_events_time_as_its_own_clock_says_it() {
    for (start, end, said) in [
        (
            "2026-02-03T12:30",
            "2026-02-03T13:30:00",
            "Tue 3 Feb 2026, 12:30–13:30",
        ),
        (
            "2026-02-03T22:00:00",
            "2026-02-04T01:00:30",
            "Tue 3 Feb 2026, 22:00 – Wed 4 Feb 2026, 01:00:30",
        ),
        // The day after the last is what Google takes.
        ("2026-02-03", "2026-02-04", "Tue 3 Feb 2026, all day"),
        (
            "2026-02-27",
            "2026-03-02",
            "Fri 27 Feb 2026 – Sun 1 Mar 2026, all day",
        ),
        // Shown as sent: no such day, an end before its start, a day with a time, not a time.
        ("2026-02-30", "2026-03-02", "2026-02-30 – 2026-03-02"),
        (
            "2026-02-03T12:30:00",
            "2026-02-03T11:30:00",
            "2026-02-03T12:30:00 – 2026-02-03T11:30:00",
        ),
        (
            "2026-02-03",
            "2026-02-04T10:00:00",
            "2026-02-03 – 2026-02-04T10:00:00",
        ),
        ("tomorrow", "later", "tomorrow – later"),
        ("20é6-02-03", "2026-02-04", "20é6-02-03 – 2026-02-04"),
    ] {
        assert_eq!(when(start, end), said);
    }
}

#[test]
fn what_is_too_long_starts_as_it_goes_on_and_ends_where_a_line_or_a_word_does() {
    let lines: Vec<String> = (0..30).map(|i| format!("Line {i}")).collect();
    assert_eq!(
        text_start(&lines.join("\n")),
        Some("Line 0\nLine 1\nLine 2\nLine 3\nLine 4\nLine 5")
    );
    let words = "word ".repeat(400);
    let start = text_start(&words).unwrap();
    assert!(words.starts_with(&format!("{start} ")) && start.len() <= 500);
    assert_eq!(text_start(&"🌱".repeat(800)).unwrap().chars().count(), 500);
    assert_eq!(text_start("Short\n\nenough"), None);
    assert_eq!(text_start(&"x\n".repeat(7)), None);
    assert_eq!((first_of(6), first_of(7)), (6, 5));
}

/// A line as it reads, old words in ~~.
fn reads(l: &Line) -> String {
    let struck = |text: &str, old: bool| {
        if old {
            format!("~~{text}~~")
        } else {
            text.into()
        }
    };
    let mut out = l.word.map(|w| format!("{w} ")).unwrap_or_default();
    if !l.people.is_empty() {
        out += &struck(&l.people.join(", "), l.old);
    }
    l.pieces
        .iter()
        .for_each(|p| out += &struck(&p.text, p.tone == Some(Tone::Old)));
    out
}

fn above(a: &GoogleAsk) -> Vec<String> {
    sheet(a).above.iter().map(reads).collect()
}

fn lines(a: &GoogleAsk) -> Vec<String> {
    sheet(a).lines.iter().map(reads).collect()
}

fn lunch() -> Looked {
    Looked {
        start: Some("2026-02-03T12:30:00".into()),
        end: Some("2026-02-03T13:30:00".into()),
        timezone: Some(LONDON.into()),
        location: Some("Dishoom".into()),
        guests: Some(vec!["ana@example.com".into(), "bo@example.com".into()]),
        ..titled("Lunch")
    }
}

fn changed(input: &str, was: &Looked) -> GoogleAsk {
    asked("calendar_update_event", &change(input), was)
}

/// `lunch`, at other times.
fn at_times(start: &str, end: &str, zone: Option<&str>) -> Looked {
    Looked {
        start: Some(start.into()),
        end: Some(end.into()),
        timezone: zone.map(String::from),
        ..lunch()
    }
}

#[test]
fn every_card_of_todays_fixture_reads_and_every_fact_of_it_is_on_it() {
    let fixture = include_str!("../../../../../../../desktop/fixtures/inline/google.json");
    let Some(Value::List(items)) = Value::read(fixture).unwrap().get("items").cloned() else {
        panic!()
    };
    assert!(items.len() > 10);
    for item in &items {
        let preview = item
            .get("permission")
            .and_then(|p| p.get("preview"))
            .unwrap();
        let said = |name| preview.get(name).and_then(Value::text);
        let about = preview.get("about").map(|a| {
            let text = |name| a.get(name).and_then(Value::text).map(String::from);
            Looked {
                title: text("title").unwrap(),
                from: text("from"),
                folder: a.get("folder") == Some(&Value::Bool(true)),
                start: text("start"),
                end: text("end"),
                timezone: text("timezone"),
                location: text("location"),
                guests: a.get("guests").map(|g| match g {
                    Value::List(of) => of
                        .iter()
                        .filter_map(Value::text)
                        .map(String::from)
                        .collect(),
                    _ => panic!(),
                }),
                more_guests: a.get("moreGuests") == Some(&Value::Bool(true)),
                ..Looked::default()
            }
        });
        let ask = read(
            true,
            said("tool").unwrap(),
            said("input").unwrap(),
            about.as_ref(),
            said("account"),
        )
        .unwrap();
        let s = sheet(&ask);
        let mut all = [above(&ask), lines(&ask)].concat();
        all.extend(s.title.map(|t| t.0));
        all.extend(s.day.map(|d| d.to_string()));
        let all = all.join("\n").replace('\u{a0}', " ").to_lowercase();
        for f in &ask.fields {
            // A time is on its day's tile and on its line.
            let timed = ["When", "New time", "New start", "New end"].contains(&f.label);
            let facts = f.values.iter().flat_map(|v| {
                if timed {
                    v.split(", ").collect()
                } else {
                    vec![&**v]
                }
            });
            for fact in facts
                .flat_map(|v| v.trim_end_matches(')').split(" ("))
                .chain(f.from.as_deref())
            {
                assert!(
                    all.contains(&fact.to_lowercase()),
                    "{}: {fact} is not in\n{all}",
                    f.label
                );
            }
        }
    }
}

#[test]
fn a_mails_card_says_who_gets_it_then_its_subject_and_a_replys_the_mail_it_answers() {
    let mail =
        r#"{"to":["ana@example.com"],"bcc":["cy@example.com"],"subject":"Lunch","body":"x"}"#;
    let a = ask("gmail_send", mail).unwrap();
    assert_eq!(above(&a), ["To ana@example.com", "Bcc cy@example.com"]);
    assert_eq!(sheet(&a).title, Some(("Lunch".into(), TitleAs::Name)));
    let reply = r#"{"thread_id":"19aa","to":["ana@example.com"],"body":"Yes"}"#;
    let known = Looked {
        from: Some("Ana <ana@example.com>".into()),
        ..titled("Lunch")
    };
    assert_eq!(
        above(&asked("gmail_reply", reply, &known))[1],
        "Replies to Lunch from Ana <ana@example.com>"
    );
    assert_eq!(
        above(&asked("gmail_reply", reply, &titled("")))[1],
        "Replies to (no subject). Couldn't look up whom it's from"
    );
    assert_eq!(
        above(&ask("gmail_reply", reply).unwrap())[1],
        "Couldn't look up which email"
    );
}

#[test]
fn an_events_card_has_its_day_on_the_tile_and_the_rest_of_its_time_beside_it() {
    let event = |start: &str, end: &str| {
        let input = format!(
            r#"{{"title":"Lunch","start":"{start}","end":"{end}","guests":["ana@example.com"]}}"#
        );
        ask("calendar_create_event", &input).unwrap()
    };
    let a = ask("calendar_create_event", &format!("{{{EVENT}}}")).unwrap();
    assert_eq!(sheet(&a).day.unwrap().to_string(), "Tue 3 Feb 2026");
    assert_eq!(
        lines(&a),
        ["12:30–13:30 Europe/London", "With ana@example.com"]
    );
    assert_eq!(lines(&event("2026-02-03", "2026-02-04"))[0], "All day");
    assert_eq!(
        lines(&event("2026-02-27", "2026-03-03"))[0],
        "Fri 27 Feb 2026 – Mon 2 Mar 2026, all day"
    );
    // What can't be read as a day has no tile, and shows as sent.
    let a = event("tomorrow", "2026-02-03T13:30:00");
    assert_eq!(
        (lines(&a)[0].as_str(), sheet(&a).day),
        ("tomorrow – 2026-02-03T13:30:00", None)
    );
}

#[test]
fn a_changed_events_card_strikes_what_it_was_beside_what_it_becomes() {
    let move_it = |start: &str, end: &str| {
        changed(
            &format!(r#""start":"{start}","end":"{end}","timezone":"Europe/London""#),
            &lunch(),
        )
    };
    let a = move_it("2026-02-05T18:30:00", "2026-02-05T19:30:00");
    assert_eq!(sheet(&a).old_day.as_deref(), Some("Tue 3 Feb"));
    assert_eq!(
        lines(&a),
        [
            "~~12:30–13:30~~ 18:30–19:30 Europe/London",
            "Dishoom",
            "With ana@example.com, bo@example.com",
            "Not changed. Google tells them.",
        ]
    );
    // Moving only the end keeps the start.
    let a = changed(r#""end":"2026-02-03T14:00:00""#, &lunch());
    assert_eq!(lines(&a)[0], "~~12:30–13:30~~ 12:30–14:00 Europe/London");
    let a = move_it("2027-02-03T12:30:00", "2027-02-03T13:30:00");
    assert_eq!(sheet(&a).old_day.as_deref(), Some("Tue 3 Feb 2026"));
    let a = changed(
        r#""title":"Late lunch","location":"","guests":["ana@example.com","cy@example.com"]"#,
        &lunch(),
    );
    assert_eq!(above(&a), ["~~Lunch~~"]);
    assert_eq!(
        lines(&a),
        [
            "12:30–13:30 Europe/London",
            "~~Dishoom~~ Removed",
            "With ana@example.com, cy@example.com",
            "Takes off ~~bo@example.com~~ and anyone else",
        ]
    );
    // Given as it is already: nothing is struck.
    let a = changed(
        r#""title":"Lunch","location":"Dishoom","guests":[]"#,
        &lunch(),
    );
    assert_eq!(above(&a), [""; 0]);
    assert_eq!(
        lines(&a),
        [
            "12:30–13:30 Europe/London",
            "Dishoom",
            "Takes off ~~ana@example.com, bo@example.com~~ and anyone else",
        ]
    );
}

fn moved(start: &str, zone: Option<&str>, was: &Looked) -> String {
    let zone = zone
        .map(|z| format!(r#","timezone":"{z}""#))
        .unwrap_or_default();
    lines(&changed(&format!(r#""start":"{start}"{zone}"#), was)).remove(0)
}

#[test]
fn moving_only_the_start_keeps_the_duration_across_midnight_and_on_whole_days() {
    let was = at_times("2026-02-03T10:00:00", "2026-02-03T11:00:00", Some(LONDON));
    assert_eq!(
        moved("2026-02-03T10:30", Some(LONDON), &was),
        "~~10:00–11:00~~ 10:30–11:30 Europe/London"
    );
    let tokyo = Looked {
        timezone: Some("Asia/Tokyo".into()),
        ..lunch()
    };
    assert_eq!(
        moved("2026-02-03T23:30", Some("Asia/Tokyo"), &tokyo),
        "~~12:30–13:30~~ Tue 3 Feb 2026, 23:30 – Wed 4 Feb 2026, 00:30 Asia/Tokyo"
    );
    assert_eq!(
        moved(
            "2026-02-28",
            None,
            &at_times("2026-02-03", "2026-02-05", None)
        ),
        "~~Tue 3 Feb 2026 – Wed 4 Feb 2026, all day~~ Sat 28 Feb 2026 – Sun 1 Mar 2026, all day"
    );
}

#[test]
fn counts_elapsed_time_across_a_clock_change_leaving_out_an_end_it_cannot_know() {
    let zone = Some(LONDON);
    assert_eq!(
        moved("2026-03-29T00:30", zone, &lunch()),
        "~~12:30–13:30~~ 00:30–02:30 Europe/London"
    );
    let was = at_times("2026-03-29T00:30:00", "2026-03-29T02:30:00", zone);
    assert_eq!(
        moved("2026-02-03T10:30", zone, &was),
        "~~00:30–02:30~~ 10:30–11:30 Europe/London"
    );
    // The local time occurs twice on this day.
    let twice = moved("2026-10-25T01:30", zone, &lunch());
    assert!(
        twice.contains("Starts Sun 25 Oct 2026, 01:30 Europe/London"),
        "{twice}"
    );
    let was = at_times("2027-10-31T01:30:00", "2027-10-31T02:30:00", zone);
    assert_eq!(
        moved("2027-10-29T10:00", zone, &was),
        "~~Sun 31 Oct 2027, 01:30–02:30~~ Starts Fri 29 Oct 2027, 10:00 Europe/London"
    );
    assert_eq!(
        moved("2026-02-03T10:30", zone, &titled("Lunch")),
        "Starts Tue 3 Feb 2026, 10:30 Europe/London"
    );
}

#[test]
fn a_changed_event_nothing_was_found_of_says_so() {
    let input = change(r#""title":"Late lunch","start":"2026-02-03T13:00:00","location":"""#);
    let a = ask("calendar_update_event", &input).unwrap();
    assert_eq!(sheet(&a).title, Some(("Late lunch".into(), TitleAs::Name)));
    assert_eq!(
        lines(&a),
        [
            "New title. Couldn't look up which event",
            "Starts Tue 3 Feb 2026, 13:00",
            "Place removed",
            "Guests not changed. Couldn't look up who is invited. Google tells them all.",
        ]
    );
}

#[test]
fn a_shares_card_says_the_file_who_gets_it_and_what_they_can_do() {
    let share =
        |role: &str| format!(r#"{{"file_id":"1Bxi","with":"ana@example.com","role":"{role}"}}"#);
    let a = asked("drive_share", &share("writer"), &titled("Q3 plan"));
    assert_eq!(
        lines(&a),
        ["Gives access to ana@example.com, who can\u{a0}edit"]
    );
    let a = ask("drive_share", &share("reader")).unwrap();
    assert_eq!(sheet(&a).title, Some(("1Bxi".into(), TitleAs::Id)));
    assert_eq!(
        lines(&a),
        [
            "Couldn't look up its name",
            "Gives access to ana@example.com, who can\u{a0}view"
        ]
    );
}

#[test]
fn names_a_person_apart_from_the_address_and_only_one_that_is_written_so() {
    assert_eq!(
        person("Ana Ruiz <ana@example.com>"),
        (Some("Ana Ruiz"), "ana@example.com")
    );
    assert_eq!(
        person("\"Ruiz, Ana\" <ana@example.com>"),
        (Some("Ruiz, Ana"), "ana@example.com")
    );
    for text in [
        "ana@example.com",
        "<ana@example.com>",
        "Ana <a@example.com>, Bo <b@example.com>",
        "Ana <a b>",
    ] {
        assert_eq!(person(text), (None, text));
    }
}
