//! Holds what the app reads against the schemas the hub publishes, so a field that goes, changes its type or may now be
//! missing fails here and not on a person's screen.
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use link::json::Json;
use link::wire::{Shape, Wire};
use link::{cloud, shapes as s};

struct Schemas<'a> {
    defs: BTreeMap<&'a str, Json<'a>>,
    seen: BTreeSet<&'static str>,
    wrong: Vec<String>,
}

fn word<'a>(j: Json<'a>, key: &str) -> Option<&'a str> {
    // Every word of a schema that matters here is plain: no escapes in it.
    j.get(key).map(|v| v.raw().trim_matches('"'))
}

impl<'a> Schemas<'a> {
    /// What a schema can be, its references and unions followed; `null` left out.
    fn cases(&self, schema: Json<'a>) -> Vec<Json<'a>> {
        if let Some(to) = word(schema, "$ref") {
            let name = to.rsplit('/').next().unwrap_or_default();
            let def = self
                .defs
                .get(name)
                .unwrap_or_else(|| panic!("no definition {name}"));
            return self.cases(*def);
        }
        for key in ["oneOf", "anyOf", "allOf"] {
            if let Some(all) = schema.get(key).and_then(Json::items) {
                let mut cases: Vec<_> = all.flat_map(|s| self.cases(s)).collect();
                if schema.get("properties").is_some() {
                    cases.push(schema);
                }
                return cases;
            }
        }
        if word(schema, "type") == Some("null") {
            return Vec::new();
        }
        vec![schema]
    }

    fn check(&mut self, at: &str, shape: &Shape, schema: Json<'a>) {
        let cases = self.cases(schema);
        let is = |kinds: &[&str]| {
            cases.iter().all(|c| {
                let kind = word(*c, "type").or_else(|| {
                    // A constant says its type by itself.
                    let first = c.get("const").or_else(|| c.get("enum")?.items()?.next())?;
                    match first.raw() {
                        "true" | "false" => Some("boolean"),
                        words => words.starts_with('"').then_some("string"),
                    }
                });
                kind.is_some_and(|k| kinds.contains(&k))
            })
        };
        let good = match shape {
            Shape::Opt(inner) => return self.check(at, inner, schema),
            Shape::Any => true,
            Shape::Str => is(&["string"]),
            Shape::Bool => {
                let only = |c: &Json| c.get("const").is_some_and(|v| v.raw() == "true");
                is(&["boolean"]) || cases.iter().all(only)
            }
            Shape::Int => is(&["integer"]),
            Shape::Num => is(&["integer", "number"]),
            Shape::Time => cases
                .iter()
                .all(|c| word(*c, "format") == Some("date-time")),
            Shape::List(of) => {
                for item in cases.iter().filter_map(|c| c.get("items")) {
                    self.check(&format!("{at}[]"), of, item);
                }
                is(&["array"])
            }
            Shape::Names(_, words) => {
                let has = |w: &&str| {
                    let quoted = format!("\"{w}\"");
                    cases.iter().any(|c| {
                        let one = c.get("const").is_some_and(|v| v.raw() == quoted);
                        one || c
                            .get("enum")
                            .and_then(Json::items)
                            .is_some_and(|mut all| all.any(|v| v.raw() == quoted))
                    })
                };
                words.iter().all(has)
            }
            Shape::Obj(name, fields) => {
                if !name.is_empty() && !self.seen.insert(name) {
                    return;
                }
                for (key, shape) in fields() {
                    self.field(at, key, &shape, &cases);
                }
                return;
            }
        };
        if !good {
            self.wrong.push(format!("{at} isn't {shape:?} any more"));
        }
    }

    fn field(&mut self, at: &str, key: &str, shape: &Shape, cases: &[Json<'a>]) {
        let at = format!("{at}.{key}");
        let found: Vec<_> = cases
            .iter()
            .filter_map(|c| c.get("properties")?.get(key))
            .collect();
        if found.is_empty() {
            return self.wrong.push(format!("{at} is gone"));
        }
        let always = cases.iter().all(|c| {
            let required = c.get("required").and_then(Json::items);
            required.is_some_and(|mut all| all.any(|k| k.str().as_deref() == Some(key)))
        });
        // These read as empty, no and long ago when they aren't there.
        let may_miss = matches!(
            shape,
            Shape::Opt(_) | Shape::List(_) | Shape::Bool | Shape::Time
        );
        if !always && !may_miss {
            self.wrong.push(format!("{at} may be missing now"));
        }
        for schema in found {
            self.check(&at, shape, schema);
        }
    }
}

#[test]
fn everything_read_is_in_the_hubs_schemas() {
    let dir =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../desktop/src/shared/contracts/schema");
    let read = |f: std::fs::DirEntry| std::fs::read_to_string(f.path()).unwrap();
    let files: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .filter(|f| f.path().extension().is_some_and(|e| e == "json"))
        .map(read)
        .collect();
    let mut schemas = Schemas {
        defs: BTreeMap::new(),
        seen: BTreeSet::new(),
        wrong: Vec::new(),
    };
    let mut names = Vec::new();
    for file in &files {
        let defs = Json::parse_str(file)
            .and_then(|j| j.get("$defs"))
            .and_then(Json::entries);
        for (name, def) in defs.into_iter().flatten() {
            names.push((name, def));
        }
    }
    for (name, def) in &names {
        schemas.defs.insert(&**name, *def);
    }
    macro_rules! read {
        ($($t:ty),* $(,)?) => { [$(<$t as Wire>::shape()),*] };
    }
    let mut roots = read![
        s::ProjectIn,
        s::MachineIn,
        s::ChatState,
        s::Said,
        s::MessageIn,
        s::Hist,
        s::Sent,
        s::Me,
        s::People,
        s::PinsIn,
        s::SectionsIn,
        s::Reads,
        s::Status,
        s::Requests,
        s::HubStatus,
        s::Bytes,
        s::Piece,
        s::Stored,
        s::Board,
        s::Agents,
        s::MessageEvent,
        s::PersonEvent,
        s::Clone,
        s::Letter,
        s::Origin,
        cloud::SignedIn,
        cloud::Accepted,
        cloud::Invited,
        cloud::Team,
    ]
    .to_vec();
    roots.extend(link::calls::shapes());
    for shape in roots {
        let Shape::Obj(name, _) = shape else {
            panic!("{shape:?}")
        };
        let def = *schemas
            .defs
            .get(name)
            .unwrap_or_else(|| panic!("no definition {name}"));
        schemas.check(name, &shape, def);
    }
    assert_eq!(schemas.wrong, Vec::<String>::new());
    // The calls the link makes; those of the cards are held in their own file.
    let calls = schemas.defs["McpTools"].get("properties").unwrap();
    for call in CALLS.iter().chain(link::calls::CALLS.concat().iter()) {
        assert!(
            calls.get(&format!("{call}.input")).is_some(),
            "{call} is gone"
        );
    }
}

const CALLS: [&str; 21] = [
    "agents_list",
    "attachment_get",
    "attachment_part",
    "attachment_put",
    "chat_history",
    "chat_pins_get",
    "chat_pins_set",
    "chat_reads_get",
    "chat_reads_set",
    "chat_sections_get",
    "chat_sections_set",
    "chat_send",
    "chat_stop",
    "device_revoke",
    "fleetd_status",
    "hub_info",
    "orders_board",
    "people_list",
    "person_avatar_get",
    "project_avatar_get",
    "status_get",
];
