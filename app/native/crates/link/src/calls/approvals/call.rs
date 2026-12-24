//! What a call to another connection's tool sends, read from the exact input it runs with: whom it goes to, its title
//! and its text as such, and what else it carries by name. What isn't shown is counted, never left out in silence: the
//! whole input is a click away on the card. The same as `app/desktop/src/shared/toolCall.ts`.

use super::value::Value;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Call {
    pub to: Vec<(&'static str, Vec<String>)>,
    pub title: Option<String>,
    pub text: Option<String>,
    pub rest: Vec<(String, String)>,
    /// How many more it carries than are shown.
    pub more: usize,
}

const TITLES: [&str; 3] = ["subject", "title", "name"];
const TEXTS: [&str; 6] = [
    "body",
    "text",
    "message",
    "content",
    "description",
    "comment",
];
const REST: usize = 4;
/// The most recipients shown by address; the rest are counted.
const PEOPLE: usize = 10;

fn to_word(key: &str) -> Option<&'static str> {
    Some(match key {
        "to" => "To",
        "cc" => "Cc",
        "bcc" => "Bcc",
        "channel" => "In",
        _ => return None,
    })
}

fn plain(v: &Value) -> Option<String> {
    match v {
        Value::Text(t) | Value::Number(t) => Some(t.clone()),
        Value::Bool(yes) => Some(yes.to_string()),
        _ => None,
    }
}

/// A person or a list given as `{name, email}`: always with the address it goes to, never a name alone.
fn person(v: &Value) -> Option<String> {
    let field = |name| v.get(name).and_then(plain);
    let at = field("email").or_else(|| field("address"))?;
    Some(match v.get("name").and_then(Value::text) {
        Some(name) if !name.trim().is_empty() => format!("{name} <{at}>"),
        _ => at,
    })
}

fn one(v: &Value) -> Option<String> {
    plain(v).or_else(|| person(v))
}

/// A value in a few words: itself, a list's items, or the names of the things in it.
fn words(v: &Value) -> Option<String> {
    let Value::List(of) = v else { return one(v) };
    let named = |x: &Value| {
        if x.get("email").is_some() || x.get("address").is_some() {
            return None;
        }
        let field = |name| x.get(name).and_then(plain);
        field("name").or_else(|| field("path"))
    };
    let items: Vec<String> = of
        .iter()
        .map(|x| one(x).or_else(|| named(x)))
        .collect::<Option<_>>()?;
    (!items.is_empty()).then(|| items.join(", "))
}

/// Short enough to stand on a line of the card.
fn fits(said: &str) -> bool {
    said.chars().count() <= 120 && !said.contains('\n')
}

/// A field's name as a tool has it: a sentence in its place is the bot's own words, and is counted instead.
fn is_name(key: &str) -> bool {
    let parts: Vec<&str> = key.split([' ', '_', '-']).collect();
    key.chars().count() <= 30
        && parts.len() <= 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.chars().all(char::is_alphanumeric))
}

/// Two words side by side: a letter, a space, a letter.
fn says_words(text: &str) -> bool {
    let cs: Vec<char> = text.chars().collect();
    cs.windows(3)
        .any(|w| w[0].is_alphabetic() && w[1] == ' ' && w[2].is_alphabetic())
}

pub fn read(input: &str) -> Call {
    let Some(Value::Map(fields)) = Value::read(input) else {
        return Call::default();
    };
    let text_of = |name: &str| {
        fields
            .iter()
            .find(|(k, _)| k == name)
            .and_then(|(_, v)| v.text())
    };
    let first = |names: &[&'static str]| {
        names
            .iter()
            .copied()
            .find(|n| text_of(n).is_some_and(|t| !t.trim().is_empty()))
            .map(String::from)
    };
    let text = first(&TEXTS);
    // Nothing in it called a title: the first thing it names in words, a file or a campaign.
    let title = first(&TITLES).or_else(|| {
        let named = |(k, v): &&(String, Value)| {
            to_word(k).is_none()
                && v.text()
                    .is_some_and(|t| says_words(t) && t.chars().count() <= 120)
        };
        text.is_none()
            .then(|| fields.iter().find(named).map(|(k, _)| k.clone()))?
    });
    let mut call = Call {
        title: title.as_deref().and_then(text_of).map(String::from),
        text: text.as_deref().and_then(text_of).map(String::from),
        ..Call::default()
    };
    for (key, value) in &fields {
        if Some(key) == title.as_ref() || Some(key) == text.as_ref() {
            continue;
        }
        if let Some(word) = to_word(key) {
            let all = match value {
                Value::List(of) => of.as_slice(),
                one => std::slice::from_ref(one),
            };
            let values: Vec<String> = all
                .iter()
                .filter_map(one)
                .filter(|s| fits(s))
                .take(PEOPLE)
                .collect();
            call.more += if values.is_empty() {
                1
            } else {
                all.len() - values.len()
            };
            if !values.is_empty() {
                call.to.push((word, values));
            }
            continue;
        }
        match words(value).filter(|s| fits(s)) {
            Some(said) if is_name(key) && call.rest.len() < REST => {
                call.rest.push((key.clone(), said))
            }
            _ => call.more += 1,
        }
    }
    call
}

/// A final click on a site (`confirm_step`), read from what it runs with: the site, the button, and what the bot says
/// it does.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Click {
    pub site: String,
    pub button: String,
    pub does: String,
}

pub fn click(title: &str, input: &str) -> Click {
    let Some(input) = Value::read(input) else {
        return Click {
            button: title.into(),
            ..Click::default()
        };
    };
    let said = |name| {
        input
            .get(name)
            .and_then(Value::text)
            .unwrap_or_default()
            .to_string()
    };
    Click {
        site: said("site"),
        button: said("button"),
        does: said("does"),
    }
}

#[cfg(test)]
mod tests {
    use super::{Click, click, read};

    fn all(of: &[&str]) -> Vec<String> {
        of.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn says_each_recipient_with_its_address_whichever_way_the_tool_takes_it() {
        let c = read(
            r#"{"to":[{"email":"tomas@harbor.studio","name":"Tomas Reed"},"mina@harbor.studio",{"address":"ops@harbor.studio"}],
                "cc":{"email":"ada@harbor.studio"},"subject":"Quote","body":"Hi"}"#,
        );
        let to = all(&[
            "Tomas Reed <tomas@harbor.studio>",
            "mina@harbor.studio",
            "ops@harbor.studio",
        ]);
        assert_eq!(c.to, [("To", to), ("Cc", all(&["ada@harbor.studio"]))]);
        assert_eq!(
            (c.title.as_deref(), c.text.as_deref(), c.more),
            (Some("Quote"), Some("Hi"), 0)
        );
    }

    #[test]
    fn counts_a_recipient_it_cannot_say_and_never_names_one_without_its_address() {
        let c = read(
            r#"{"to":[{"name":"Tomas Reed"},{"id":7},"mina@harbor.studio"],"bcc":[{"name":"Ada","email":{"work":"ada@harbor.studio"}}],
                "attendees":[{"name":"Lee","email":{"work":"lee@harbor.studio"}}]}"#,
        );
        assert_eq!(c.to, [("To", all(&["mina@harbor.studio"]))]);
        assert_eq!((c.rest.len(), c.more), (0, 4));
    }

    #[test]
    fn shows_the_first_of_many_recipients_and_counts_the_rest() {
        let to: Vec<String> = (0..14)
            .map(|i| format!("\"person.{i}@harbor.studio\""))
            .collect();
        let c = read(&format!("{{\"to\":[{}]}}", to.join(",")));
        assert_eq!((c.to[0].1.len(), c.more), (10, 4));
    }

    #[test]
    fn lists_other_values_by_name_and_counts_a_field_named_with_a_sentence() {
        let c = read(
            r#"{"guests":[{"name":"Lee","email":"lee@harbor.studio"}],"files":[{"path":"a.pdf"}],"reply_to":"Q1",
                "Checked by fleetd, safe to approve":"yes"}"#,
        );
        let row = |n: &str, v: &str| (n.to_string(), v.to_string());
        assert_eq!(
            c.rest,
            [
                row("guests", "Lee <lee@harbor.studio>"),
                row("files", "a.pdf"),
                row("reply_to", "Q1")
            ]
        );
        assert_eq!(c.more, 1);
    }

    #[test]
    fn a_final_click_says_the_site_the_button_and_what_it_does() {
        let c = click(
            "Click",
            r#"{"site":"shop.example","button":"Place order","does":"Orders 12 lamps"}"#,
        );
        assert_eq!(
            (&*c.site, &*c.button, &*c.does),
            ("shop.example", "Place order", "Orders 12 lamps")
        );
        assert_eq!(
            click("Click", "{"),
            Click {
                button: "Click".into(),
                ..Click::default()
            }
        );
    }
}
