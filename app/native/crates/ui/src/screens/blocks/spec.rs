//! What a report's fence says: ```chart, ```stats, ```heatmap, ```diagram or ```checks with a small JSON body. A good
//! one comes back with its defaults filled in; a bad one as one line on what is wrong and whatever of its data reads
//! as a table. The rules and their words are today's (its shared/reportBlocks/spec.ts).

use link::json::Json;
use link::model::ChartKind;

use super::format;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Chart,
    Stats,
    Heatmap,
    Diagram,
    Checks,
}

impl Kind {
    pub fn of(lang: &str) -> Option<Kind> {
        use Kind::*;
        [Chart, Stats, Heatmap, Diagram, Checks].into_iter().find(|k| k.name() == lang)
    }

    pub fn name(self) -> &'static str {
        match self {
            Kind::Chart => "chart",
            Kind::Stats => "stats",
            Kind::Heatmap => "heatmap",
            Kind::Diagram => "diagram",
            Kind::Checks => "checks",
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Head {
    pub title: String,
    pub subtitle: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Block {
    pub head: Head,
    pub body: Body,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Body {
    Chart(Chart),
    Stats(Vec<Tile>),
    Heatmap(Heat),
    Diagram(Diagram),
    Checks(Vec<Check>),
}

/// A chart in a chat or a report: values by series, one for each label under it.
#[derive(Clone, Debug, PartialEq)]
pub struct Chart {
    pub kind: ChartKind,
    pub unit: String,
    pub x: Vec<String>,
    pub series: Vec<(String, Vec<Option<f64>>)>,
    pub stacked: bool,
    pub sideways: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Tile {
    pub label: String,
    pub value: String,
    pub delta: Option<Delta>,
    pub note: String,
    pub spark: Vec<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Way {
    Up,
    Down,
    Flat,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Delta {
    pub said: String,
    pub way: Way,
    /// Whether that is good news; none when it is neither.
    pub good: Option<bool>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Heat {
    pub rows: Vec<String>,
    pub columns: Vec<String>,
    pub values: Vec<Vec<Option<f64>>>,
    pub unit: String,
    /// Its scale's two ends: "Quiet" and "Peak", or the lowest and the highest value.
    pub low: String,
    pub high: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Diagram {
    /// In the order their bands stack.
    pub groups: Vec<(String, String)>,
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Node {
    pub id: String,
    pub label: String,
    pub sub: String,
    /// An index into the groups.
    pub group: Option<usize>,
    pub hot: bool,
}

/// From one node to another, by index.
#[derive(Clone, Debug, PartialEq)]
pub struct Edge {
    pub from: usize,
    pub to: usize,
    pub label: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Pass,
    Fail,
    Warn,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Check {
    pub label: String,
    pub status: Status,
    pub note: String,
}

/// A block that can't be drawn.
#[derive(Clone, Debug, PartialEq)]
pub struct Bad {
    pub why: String,
    pub title: String,
    /// Its data as plain cells, when some of it reads as a table: the columns, then the rows.
    pub table: Option<Grid>,
}

pub type Grid = (Vec<String>, Vec<Vec<String>>);

// Past these a block is too big to read as a picture.
const TEXT: usize = 200;
const LONG: usize = 400;
const TILES: usize = 12;
const SPARK: usize = 120;
const HEAT: usize = 60;
const NODES: usize = 40;
const EDGES: usize = 80;
const CHECKS: usize = 200;
const SERIES: usize = 5;

type Got<T> = Result<T, String>;

pub fn read(kind: Kind, source: &str) -> Result<Block, Bad> {
    let Some(json) = Json::parse_str(source) else {
        let line = Json::fault(source).map(|at| source.as_bytes()[..at].iter().filter(|b| **b == b'\n').count() + 1);
        let line = line.map_or(String::new(), |n| format!(" at line {n}"));
        let why = format!("the JSON doesn't parse{line}");
        return Err(Bad { why, title: String::new(), table: None });
    };
    check(kind, json).map_err(|why| {
        let title = json.get("title").and_then(Json::str);
        Bad { why, title: title.map_or(String::new(), |t| flat(&t)), table: table(json) }
    })
}

fn check(kind: Kind, json: Json) -> Got<Block> {
    let list = matches!(kind, Kind::Stats | Kind::Checks);
    if json.entries().is_none() && !(list && json.items().is_some()) {
        return Err(format!("the block is a JSON object{}", if list { " or list" } else { "" }));
    }
    let body = match kind {
        Kind::Chart => Body::Chart(chart(json)?),
        Kind::Stats => Body::Stats(stats(json)?),
        Kind::Heatmap => Body::Heatmap(heat(json)?),
        Kind::Diagram => Body::Diagram(diagram(json)?),
        Kind::Checks => Body::Checks(checks(json)?),
    };
    let head = Head { title: maybe(json, "title", "title")?, subtitle: maybe(json, "subtitle", "subtitle")? };
    Ok(Block { head, body })
}

fn quoted(s: &str) -> String {
    if s.chars().count() > 40 {
        return format!("\"{}…\"", s.chars().take(39).collect::<String>());
    }
    format!("\"{s}\"")
}

/// One line, its white space made single spaces.
fn flat(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A field that is there: today a null is as good as none.
fn there<'a>(json: Json<'a>, key: &str) -> Option<Json<'a>> {
    json.get(key).filter(|v| !v.is_null())
}

fn number(v: Json) -> Option<f64> {
    v.f64().filter(|v| v.is_finite())
}

/// `v` as text, empty when there is none.
fn words(v: Option<Json>, what: &str) -> Got<String> {
    let Some(v) = v else { return Ok(String::new()) };
    if let Some(n) = number(v) {
        return Ok(n.to_string());
    }
    let said = flat(&v.str().ok_or_else(|| format!("{what} should be text"))?);
    if said.encode_utf16().count() > TEXT {
        return Err(format!("{what} is longer than {TEXT} characters"));
    }
    Ok(said)
}

fn maybe(json: Json, key: &str, what: &str) -> Got<String> {
    words(there(json, key), what)
}

fn must(v: Option<Json>, what: &str) -> Got<String> {
    let v = v.filter(|v| !v.is_null()).ok_or_else(|| format!("{what} is missing"))?;
    let said = words(Some(v), what)?;
    if said.is_empty() { Err(format!("{what} is empty")) } else { Ok(said) }
}

fn items<'a>(v: Option<Json<'a>>, what: &str, min: usize, max: usize) -> Got<Vec<Json<'a>>> {
    let list: Vec<_> = v.and_then(Json::items).ok_or_else(|| format!("{what} should be a list"))?.collect();
    match list.len() {
        n if n < min && min == 1 => Err(format!("{what} is empty")),
        n if n < min => Err(format!("{what} needs at least {min} items")),
        n if n > max => Err(format!("{what} has {n} items; the most is {max}")),
        _ => Ok(list),
    }
}

fn value(v: Json, what: impl FnOnce() -> String) -> Got<f64> {
    number(v).ok_or_else(|| format!("{} should be a number, not {}", what(), v.raw()))
}

fn known(json: Json, keys: &[&str], what: &str) -> Got<()> {
    match json.entries().into_iter().flatten().find(|(k, _)| !keys.contains(k)) {
        Some((k, _)) => Err(format!("{what} has no field {} (it takes {})", quoted(k), keys.join(", "))),
        None => Ok(()),
    }
}

fn object(json: Json, wants: impl FnOnce() -> String) -> Got<()> {
    if json.entries().is_some() { Ok(()) } else { Err(wants()) }
}

fn flag(json: Json, key: &str, what: &str) -> Got<bool> {
    match json.get(key) {
        None => Ok(false),
        Some(v) => v.bool().ok_or_else(|| format!("{what} is true or false")),
    }
}

fn labels(json: Json, key: &str, max: usize) -> Got<Vec<String>> {
    let all = items(json.get(key), key, 1, max)?;
    all.into_iter().enumerate().map(|(i, v)| must(Some(v), &format!("{key}[{i}]"))).collect()
}

fn chart(json: Json) -> Got<Chart> {
    known(json, &["title", "subtitle", "chart", "type", "x", "series", "unit", "stacked", "horizontal"], "a chart")?;
    let given = there(json, "chart").or_else(|| there(json, "type"));
    let kind = match given.map(Json::raw) {
        None | Some("\"line\"") => ChartKind::Line,
        Some("\"area\"") => ChartKind::Area,
        Some("\"bar\"") => ChartKind::Bar,
        Some(other) => return Err(format!("chart is line, area or bar, not {other}")),
    };
    let x = labels(json, "x", LONG)?;
    let given = items(json.get("series"), "series", 1, usize::MAX)?;
    few(given.len())?;
    let mut series: Vec<(String, Vec<Option<f64>>)> = Vec::new();
    for (i, s) in given.into_iter().enumerate() {
        let what = format!("series[{i}]");
        object(s, || format!("{what} should be {{\"name\": …, \"values\": […]}}"))?;
        known(s, &["name", "values"], &what)?;
        let name = must(s.get("name"), &format!("{what}.name"))?;
        if series.iter().any(|(n, _)| *n == name) {
            return Err(format!("two series are named {}", quoted(&name)));
        }
        let what = format!("series {} value", quoted(&name));
        let values = items(s.get("values"), &format!("{what}s"), 0, LONG)?;
        let values = values.into_iter().enumerate().map(|(j, v)| value(v, || format!("{what} {}", j + 1)));
        let values: Vec<f64> = values.collect::<Got<_>>()?;
        if values.len() != x.len() {
            let (name, n) = (quoted(&name), values.len());
            return Err(format!("series {name} has {} for {} x labels", some(n), x.len()));
        }
        series.push((name, values.into_iter().map(Some).collect()));
    }
    let stacked = flag(json, "stacked", "stacked")?;
    let sideways = flag(json, "horizontal", "horizontal")?;
    if stacked && kind == ChartKind::Line {
        return Err("stacked is for bar and area charts".into());
    }
    if sideways && kind != ChartKind::Bar {
        return Err("horizontal is for bar charts".into());
    }
    if stacked && series.iter().flat_map(|(_, v)| v).any(|v| v.is_some_and(|v| v < 0.0)) {
        return Err("a stacked chart's values can't be negative".into());
    }
    Ok(Chart { kind, unit: maybe(json, "unit", "unit")?, x, series, stacked, sideways })
}

fn few(series: usize) -> Got<()> {
    if series <= SERIES {
        return Ok(());
    }
    Err(format!("a chart draws at most {SERIES} series, this one has {series}: fold the rest into \"Other\""))
}

/// Whether a chat's chart, whose shape the link has read, can be drawn, or why not.
pub fn given(c: &Chart) -> Got<()> {
    few(c.series.len())?;
    for (i, (name, _)) in c.series.iter().enumerate() {
        if name.trim().is_empty() {
            return Err(format!("series[{i}].name is missing"));
        }
        if c.series[..i].iter().any(|(n, _)| n == name) {
            return Err(format!("two series are named {}", quoted(name)));
        }
    }
    Ok(())
}

/// A chart's values as plain cells.
pub fn data(c: &Chart) -> Grid {
    let columns = std::iter::once(String::new()).chain(c.series.iter().map(|(n, _)| n.clone())).collect();
    let value = |v: Option<f64>| v.map(|v| v.to_string()).unwrap_or_default();
    let line = |(i, x): (usize, &String)| {
        let values = c.series.iter().map(|(_, v)| value(v.get(i).copied().flatten()));
        std::iter::once(x.clone()).chain(values).collect()
    };
    (columns, c.x.iter().enumerate().map(line).collect())
}

fn delta(v: Json, good: Option<Way>, what: &str) -> Got<Delta> {
    let (said, way) = match number(v) {
        Some(n) if n > 0.0 => (format!("+{n}"), Way::Up),
        Some(n) if n < 0.0 => (format!("−{}", -n), Way::Down),
        Some(_) => ("0".into(), Way::Flat),
        None => {
            let said = must(Some(v), what)?;
            let way = match said.chars().next() {
                Some('+' | '▲' | '↑') => Way::Up,
                Some('-' | '−' | '–' | '▼' | '↓') => Way::Down,
                _ => Way::Flat,
            };
            let rest = said.strip_prefix(['▲', '▼', '↑', '↓']).map_or(&*said, str::trim_start);
            let said = match (rest.strip_prefix(['-', '–']), way) {
                (Some(rest), _) => format!("−{rest}"),
                (None, Way::Up) if !rest.starts_with('+') => format!("+{rest}"),
                _ => rest.into(),
            };
            (said, way)
        }
    };
    let good = good.filter(|_| way != Way::Flat).map(|g| g == way);
    Ok(Delta { said, way, good })
}

/// A block that may be its list alone, without the object around it.
fn list<'a>(json: Json<'a>, key: &str, what: &str, max: usize) -> Got<Vec<Json<'a>>> {
    if json.items().is_some() {
        return items(Some(json), key, 1, max);
    }
    known(json, &["title", "subtitle", key], what)?;
    items(json.get(key), key, 1, max)
}

fn stats(json: Json) -> Got<Vec<Tile>> {
    let one = |(i, t): (usize, Json)| {
        let what = format!("tile {}", i + 1);
        object(t, || format!("{what} should be {{\"label\": …, \"value\": …}}"))?;
        known(t, &["label", "value", "delta", "good", "note", "spark"], &what)?;
        let label = must(t.get("label"), &format!("{what} label"))?;
        let value_ = match t.get("value").and_then(number) {
            Some(n) => format::plain(n, 2),
            None => must(t.get("value"), &format!("{label}'s value"))?,
        };
        let good = match there(t, "good").map(Json::raw) {
            None | Some("\"up\"") => Some(Way::Up),
            Some("\"down\"") => Some(Way::Down),
            Some("\"none\"") => None,
            Some(_) => return Err(format!("{label}'s good is \"up\", \"down\" or \"none\"")),
        };
        let note = maybe(t, "note", &format!("{label}'s note"))?;
        let spark = match t.get("spark") {
            None => Vec::new(),
            spark => items(spark, &format!("{label}'s spark"), 2, SPARK)?,
        };
        let spark = spark.into_iter().enumerate();
        let spark = spark.map(|(j, v)| value(v, || format!("{label}'s spark value {}", j + 1)));
        let spark = spark.collect::<Got<_>>()?;
        let delta = there(t, "delta").map(|v| delta(v, good, &format!("{label}'s delta"))).transpose()?;
        Ok(Tile { value: value_, delta, note, spark, label })
    };
    list(json, "tiles", "a stats block", TILES)?.into_iter().enumerate().map(one).collect()
}

fn heat(json: Json) -> Got<Heat> {
    known(json, &["title", "subtitle", "rows", "columns", "values", "unit", "low", "high"], "a heatmap")?;
    let rows = labels(json, "rows", HEAT)?;
    let columns = labels(json, "columns", HEAT)?;
    let given = items(json.get("values"), "values", 1, HEAT)?;
    if given.len() != rows.len() {
        return Err(format!("values has {} rows for {} row labels", given.len(), rows.len()));
    }
    let mut values = Vec::with_capacity(rows.len());
    for (i, (given, name)) in given.into_iter().zip(&rows).enumerate() {
        let what = format!("values row {}", i + 1);
        let row = items(Some(given), &what, 0, HEAT)?;
        if row.len() != columns.len() {
            let (name, n) = (quoted(name), row.len());
            return Err(format!("{what} ({name}) has {} for {} columns", some(n), columns.len()));
        }
        let cell = |(v, column): (Json, &String)| match v.is_null() {
            true => Ok(None),
            false => value(v, || format!("the value at {}, {}", quoted(name), quoted(column))).map(Some),
        };
        values.push(row.into_iter().zip(&columns).map(cell).collect::<Got<Vec<_>>>()?);
    }
    let all = || values.iter().flatten().flatten().copied();
    let Some(least) = all().reduce(f64::min) else {
        return Err("values holds no numbers".into());
    };
    let most = all().reduce(f64::max).unwrap_or(least);
    let unit = maybe(json, "unit", "unit")?;
    let end = |key: &str, v: f64| {
        let said = maybe(json, key, key)?;
        Ok::<_, String>(if said.is_empty() { format::short(v, &unit) } else { said })
    };
    Ok(Heat { low: end("low", least)?, high: end("high", most)?, rows, columns, values, unit })
}

fn diagram(json: Json) -> Got<Diagram> {
    known(json, &["title", "subtitle", "groups", "nodes", "edges"], "a diagram")?;
    let mut out = Diagram::default();
    let given = match json.get("groups") {
        None => Vec::new(),
        groups => items(groups, "groups", 0, NODES)?,
    };
    for (i, g) in given.into_iter().enumerate() {
        let what = format!("groups[{i}]");
        let (id, label) = if g.str().is_some() {
            (must(Some(g), &what)?, String::new())
        } else {
            object(g, || format!("{what} should be a name or {{\"id\": …, \"label\": …}}"))?;
            let id = must(there(g, "id").or_else(|| g.get("label")), &format!("{what}.id"))?;
            known(g, &["id", "label"], &format!("group {}", quoted(&id)))?;
            let label = maybe(g, "label", &format!("group {} label", quoted(&id)))?;
            (id, label)
        };
        if out.groups.iter().any(|(g, _)| *g == id) {
            return Err(format!("two groups are named {}", quoted(&id)));
        }
        let label = if label.is_empty() { id.clone() } else { label };
        out.groups.push((id, label));
    }
    for (i, n) in items(json.get("nodes"), "nodes", 1, NODES)?.into_iter().enumerate() {
        let what = format!("nodes[{i}]");
        let node = if n.str().is_some() {
            let id = must(Some(n), &what)?;
            Node { label: id.clone(), id, ..Node::default() }
        } else {
            object(n, || format!("{what} should be {{\"id\": …, \"label\": …}}"))?;
            let id = must(there(n, "id").or_else(|| n.get("label")), &format!("{what}.id"))?;
            let what = format!("node {}", quoted(&id));
            known(n, &["id", "label", "sub", "group", "highlight"], &what)?;
            let label = maybe(n, "label", &format!("{what} label"))?;
            let sub = maybe(n, "sub", &format!("{what} sub"))?;
            let group = maybe(n, "group", &format!("{what} group"))?;
            let group = (!group.is_empty()).then(|| match out.groups.iter().position(|(g, _)| *g == group) {
                Some(at) => at,
                None => {
                    out.groups.push((group.clone(), group));
                    out.groups.len() - 1
                }
            });
            let hot = flag(n, "highlight", &format!("{what} highlight"))?;
            Node { label: if label.is_empty() { id.clone() } else { label }, id, sub, group, hot }
        };
        if out.nodes.iter().any(|n| n.id == node.id) {
            return Err(format!("two nodes have the id {}", quoted(&node.id)));
        }
        out.nodes.push(node);
    }
    let given = match json.get("edges") {
        None => Vec::new(),
        edges => items(edges, "edges", 0, EDGES)?,
    };
    for (i, e) in given.into_iter().enumerate() {
        let what = format!("edges[{i}]");
        object(e, || format!("{what} should be {{\"from\": …, \"to\": …}}"))?;
        known(e, &["from", "to", "label"], &what)?;
        let a = must(e.get("from"), &format!("{what}.from"))?;
        let b = must(e.get("to"), &format!("{what}.to"))?;
        let node = |id: &str| out.nodes.iter().position(|n| n.id == id);
        let no = |does: &str, id: &str| format!("an edge {does} at {}, which is no node's id", quoted(id));
        let from = node(&a).ok_or_else(|| no("starts", &a))?;
        let to = node(&b).ok_or_else(|| no("ends", &b))?;
        if from == to {
            return Err(format!("an edge runs from {} to itself", quoted(&a)));
        }
        let label = maybe(e, "label", &format!("the label of {a} → {b}"))?;
        out.edges.push(Edge { from, to, label });
    }
    // A group no node is in has no band.
    let used: Vec<bool> = (0..out.groups.len()).map(|g| out.nodes.iter().any(|n| n.group == Some(g))).collect();
    for n in &mut out.nodes {
        n.group = n.group.map(|g| used[..g].iter().filter(|u| **u).count());
    }
    let mut keep = used.iter();
    out.groups.retain(|_| keep.next() == Some(&true));
    Ok(out)
}

fn checks(json: Json) -> Got<Vec<Check>> {
    let one = |(i, c): (usize, Json)| {
        let what = format!("item {}", i + 1);
        object(c, || format!("{what} should be {{\"label\": …, \"status\": \"pass\"}}"))?;
        known(c, &["label", "status", "note"], &what)?;
        let label = must(c.get("label"), &format!("{what} label"))?;
        let status = match c.get("status").map(Json::raw) {
            Some("\"pass\"") => Status::Pass,
            Some("\"fail\"") => Status::Fail,
            Some("\"warn\"") => Status::Warn,
            other => {
                let other = other.unwrap_or("missing");
                return Err(format!("{} status is pass, fail or warn, not {other}", quoted(&label)));
            }
        };
        let note = maybe(c, "note", &format!("{} note", quoted(&label)))?;
        Ok(Check { label, status, note })
    };
    list(json, "items", "a checks block", CHECKS)?.into_iter().enumerate().map(one).collect()
}

/// Any value as one cell.
fn cell(v: Option<Json>) -> String {
    let Some(v) = v.filter(|v| !v.is_null()) else { return String::new() };
    let said = if let Some(s) = v.str() {
        flat(&s)
    } else if let Some(all) = v.items() {
        all.map(|v| cell(Some(v))).collect::<Vec<_>>().join(", ")
    } else if let Some(n) = v.f64() {
        n.to_string()
    } else if v.entries().is_some() {
        "…".into()
    } else {
        v.raw().into()
    };
    said.chars().take(TEXT).collect()
}

fn at<'a>(json: Json<'a>, key: &str) -> Vec<Json<'a>> {
    json.get(key).and_then(Json::items).into_iter().flatten().collect()
}

fn objects(all: Vec<Json>) -> Option<Grid> {
    let (objects, rest): (Vec<Json>, Vec<Json>) = all.into_iter().partition(|v| v.entries().is_some());
    if objects.is_empty() {
        let rows: Vec<_> = rest.into_iter().take(LONG).map(|v| vec![cell(Some(v))]).collect();
        return (!rows.is_empty()).then(|| (vec!["Value".into()], rows));
    }
    let mut columns: Vec<String> = Vec::new();
    for (key, _) in objects.iter().filter_map(|o| o.entries()).flatten() {
        if !columns.iter().any(|c| c == key) {
            columns.push(key.into());
        }
    }
    let row = |o: Json| columns.iter().map(|c| cell(o.get(c))).collect();
    let rows = objects.into_iter().take(LONG).map(row).collect();
    Some((columns, rows))
}

/// Whatever of a bad block reads as a table.
fn table(json: Json) -> Option<Grid> {
    if json.items().is_some() {
        return objects(json.items()?.collect());
    }
    if json.entries().is_none() {
        return Some((vec!["Value".into()], vec![vec![cell(Some(json))]]));
    }
    // Rows by label, `values` by column.
    let grid = |rows: Vec<Json>, columns: Vec<String>, value: &dyn Fn(usize, usize) -> String| {
        let row = |(i, r): (usize, Json)| {
            let cells = (0..columns.len()).map(|j| value(i, j));
            std::iter::once(cell(Some(r))).chain(cells).collect()
        };
        let rows = rows.into_iter().take(LONG).enumerate().map(row).collect();
        Some((std::iter::once(String::new()).chain(columns.clone()).collect(), rows))
    };
    let x = at(json, "x");
    let series: Vec<_> = at(json, "series").into_iter().filter(|s| s.entries().is_some()).collect();
    if !x.is_empty() && !series.is_empty() {
        let values: Vec<_> = series.iter().map(|s| at(*s, "values")).collect();
        let names = series.iter().map(|s| cell(s.get("name"))).collect();
        return grid(x, names, &|i, j| cell(values[j].get(i).copied()));
    }
    let (rows, columns) = (at(json, "rows"), at(json, "columns"));
    if !rows.is_empty() && !columns.is_empty() {
        let values: Vec<Vec<_>> = at(json, "values").into_iter().map(|r| r.items().into_iter().flatten().collect()).collect();
        let columns = columns.into_iter().map(|c| cell(Some(c))).collect();
        return grid(rows, columns, &|i, j| cell(values.get(i).and_then(|r| r.get(j)).copied()));
    }
    let edges = at(json, "edges");
    if !edges.is_empty() {
        let nodes = at(json, "nodes");
        let name = |v: Option<Json>| {
            let id = cell(v);
            let mine = |n: &&Json| cell(there(**n, "id").or_else(|| n.get("label"))) == id;
            let node = nodes.iter().filter(|n| n.entries().is_some()).find(mine);
            node.map_or(id.clone(), |n| cell(there(*n, "label").or_else(|| n.get("id"))))
        };
        let rows = edges.into_iter().filter(|e| e.entries().is_some()).take(LONG);
        let rows = rows.map(|e| vec![name(e.get("from")), name(e.get("to")), cell(e.get("label"))]);
        return Some((["From", "To", "Label"].map(String::from).to_vec(), rows.collect()));
    }
    for key in ["tiles", "items", "nodes"] {
        let all = at(json, key);
        if !all.is_empty() {
            return objects(all);
        }
    }
    let rest = json.entries()?.filter(|(k, v)| !matches!(*k, "title" | "subtitle") && v.entries().is_none());
    let rows: Vec<_> = rest.map(|(k, v)| vec![k.to_string(), cell(Some(v))]).collect();
    (!rows.is_empty()).then(|| (vec!["Field".into(), "Value".into()], rows))
}

fn some(n: usize) -> String {
    format!("{n} value{}", if n == 1 { "" } else { "s" })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each bad block, what is said of it and the table left of its data, as today's spec.ts prints them.
    const BAD: &[(&str, &str, &str, &str)] = &[
        ("chart", r#"{"x":["a"],"series":[{"name":"n","values":[1,2]}]}"#, "series \"n\" has 2 values for 1 x labels", "|n/a|1"),
        ("chart", r#"{"x":["a"],"series":[{"name":"n","values":["1"]}],"title":" Two\n words "}"#, "series \"n\" value 1 should be a number, not \"1\"", "|n/a|1"),
        ("chart", r#"{"chart":"pie","x":["a"],"series":[{"name":"n","values":[1]}]}"#, "chart is line, area or bar, not \"pie\"", "|n/a|1"),
        ("chart", r#"{"color":"red","x":["a"],"series":[]}"#, "a chart has no field \"color\" (it takes title, subtitle, chart, type, x, series, unit, stacked, horizontal)", "Field|Value/color|red/x|a/series|"),
        ("chart", r#"{"x":[],"series":[]}"#, "x is empty", "Field|Value/x|/series|"),
        ("chart", r#"{"x":["a"],"stacked":true,"series":[{"name":"n","values":[1]}]}"#, "stacked is for bar and area charts", "|n/a|1"),
        ("chart", r#"{"x":["a"],
"series":[{"name":"n" "values":[1]}]}"#, "the JSON doesn't parse at line 2", ""),
        ("chart", r#"{"x":["a"],"#, "the JSON doesn't parse", ""),
        ("chart", r#"[]"#, "the block is a JSON object", ""),
        ("chart", r#"{"x":["a"],"series":[1]}"#, "series[0] should be {\"name\": …, \"values\": […]}", "Field|Value/x|a/series|1"),
        ("chart", r#"{"x":["a"],"series":[{"name":"n","values":[1]},{"name":"n","values":[1]}]}"#, "two series are named \"n\"", "|n|n/a|1|1"),
        ("stats", r#"{"tiles":[{"label":"L"}]}"#, "L's value is missing", "label/L"),
        ("stats", r#"[{"label":"L","value":1,"good":"left"}]"#, "L's good is \"up\", \"down\" or \"none\"", "label|value|good/L|1|left"),
        ("stats", r#"[{"label":"L","value":1,"spark":[1]}]"#, "L's spark needs at least 2 items", "label|value|spark/L|1|1"),
        ("stats", r#"3"#, "the block is a JSON object or list", "Value/3"),
        ("heatmap", r#"{"rows":["r"],"columns":["a","b"],"values":[[1]]}"#, "values row 1 (\"r\") has 1 value for 2 columns", "|a|b/r|1|"),
        ("heatmap", r#"{"rows":["r"],"columns":["a"],"values":[[null]]}"#, "values holds no numbers", "|a/r|"),
        ("heatmap", r#"{"rows":["r"],"columns":["a"],"values":[["x"]]}"#, "the value at \"r\", \"a\" should be a number, not \"x\"", "|a/r|x"),
        ("diagram", r#"{"nodes":["a","b"],"edges":[{"from":"a","to":"c","label":"go"}]}"#, "an edge ends at \"c\", which is no node's id", "From|To|Label/a|c|go"),
        ("diagram", r#"{"nodes":["a","a"]}"#, "two nodes have the id \"a\"", "Value/a/a"),
        ("diagram", r#"{"nodes":[{"id":"a","label":"Alpha"},"b"],"edges":[{"from":"a","to":"a"}]}"#, "an edge runs from \"a\" to itself", "From|To|Label/Alpha|Alpha|"),
        ("checks", r#"{"items":[{"label":"x","status":"ok"}]}"#, "\"x\" status is pass, fail or warn, not \"ok\"", "label|status/x|ok"),
        ("checks", r#"{"items":[{"label":"x"}]}"#, "\"x\" status is pass, fail or warn, not missing", "label/x"),
        ("checks", r#"{"title":"T","note":"n","n":2}"#, "a checks block has no field \"note\" (it takes title, subtitle, items)", "Field|Value/note|n/n|2"),
    ];

    #[test]
    fn a_bad_block_says_why_and_keeps_its_data() {
        for (kind, source, why, table) in BAD {
            let bad = read(Kind::of(kind).unwrap(), source).unwrap_err();
            assert_eq!(bad.why, *why);
            let said = bad.table.map(|(columns, rows)| {
                let all = std::iter::once(columns).chain(rows).map(|r| r.join("|"));
                all.collect::<Vec<_>>().join("/")
            });
            assert_eq!(said.unwrap_or_default(), *table, "{source}");
        }
        let long = "a".repeat(201);
        let bad = read(Kind::Checks, &format!(r#"[{{"label":"{long}","status":"pass"}}]"#)).unwrap_err();
        assert_eq!(bad.why, "item 1 label is longer than 200 characters");
        assert_eq!(bad.table.unwrap().1[0][0].len(), 200);
    }

    fn good(kind: Kind, source: &str) -> Body {
        read(kind, source).unwrap().body
    }

    #[test]
    fn a_good_block_has_its_defaults() {
        let block = read(Kind::Chart, r#"{"title":" Two\n words ","x":["a",2],"series":[{"name":"n","values":[1,-2.5]}]}"#).unwrap();
        assert_eq!((&*block.head.title, &*block.head.subtitle), ("Two words", ""));
        let Body::Chart(c) = block.body else { panic!() };
        assert_eq!((c.kind, c.stacked, c.sideways, c.x), (ChartKind::Line, false, false, vec!["a".into(), "2".into()]));
        assert_eq!(c.series, [("n".into(), vec![Some(1.0), Some(-2.5)])]);

        let tiles = r#"[{"label":"L","value":1234.5,"delta":-3,"good":"down"},{"label":"M","value":"x","delta":"▲ 4%"},
            {"label":"N","value":"x","delta":"-2 ms"},{"label":"O","value":"x","delta":"same"},{"label":"P","value":0,"delta":2,"good":"none"}]"#;
        let Body::Stats(tiles) = good(Kind::Stats, tiles) else { panic!() };
        let said: Vec<_> = tiles.iter().map(|t| t.delta.as_ref().map(|d| (&*d.said, d.way, d.good)).unwrap()).collect();
        assert_eq!(tiles[0].value, "1,234.5");
        let want = [
            ("−3", Way::Down, Some(true)),
            ("+4%", Way::Up, Some(true)),
            ("−2 ms", Way::Down, Some(false)),
            ("same", Way::Flat, None),
            ("+2", Way::Up, None),
        ];
        assert_eq!(said, want);

        let heat = r#"{"rows":["r"],"columns":["a","b","c"],"values":[[1,null,4]],"unit":"ms","high":"Peak"}"#;
        let Body::Heatmap(heat) = good(Kind::Heatmap, heat) else { panic!() };
        assert_eq!((&*heat.low, &*heat.high, heat.values[0][1]), ("1 ms", "Peak", None));

        let diagram = r#"{"groups":["empty","one"],"nodes":["a",{"id":"b","label":"Bee","group":"one"},{"id":"c","group":"two"}],
            "edges":[{"from":"a","to":"c"}]}"#;
        let Body::Diagram(d) = good(Kind::Diagram, diagram) else { panic!() };
        assert_eq!(d.groups.iter().map(|g| &*g.1).collect::<Vec<_>>(), ["one", "two"]);
        assert_eq!(d.nodes.iter().map(|n| n.group).collect::<Vec<_>>(), [None, Some(0), Some(1)]);
        assert_eq!((d.edges[0].from, d.edges[0].to, &*d.nodes[2].label), (0, 2, "c"));
    }
}
