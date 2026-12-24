//! The page a browser had after a step, as a person reads one: its headings, links, buttons and fields, a line each,
//! from the HTML its computer wrote down. The HTML is only ever read: no script runs, nothing of it loads, and none of
//! it is drawn. What a password field holds is never shown, whatever the HTML says.

use std::borrow::Cow;

/// The most lines a page shows: a huge one is cut, not slow.
const ROWS: usize = 600;
/// How much of its words names an element.
const NAME: usize = 120;
/// A longer name is a paragraph, no name for a step to say.
const SHORT: usize = 40;

/// Never closed, so they hold nothing.
const VOID: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
];
/// What is in them is text, tags and all.
const RAW: &[&str] = &["script", "style", "textarea", "title", "noscript", "iframe", "xmp", "noembed", "noframes"];
const SKIP: &[&str] = &["script", "style", "noscript", "template", "svg", "head", "meta", "link"];
/// They are named by their label alone: their words are their children's.
const HOLDS: &[&str] = &[
    "form", "table", "ul", "ol", "header", "nav", "main", "aside", "footer", "dialog", "section", "div",
];
const FIELDS: &[&str] = &["input", "select", "textarea"];
const HEADINGS: &[&str] = &["h1", "h2", "h3", "h4", "h5", "h6"];

const ROLES: &[(&str, &str)] = &[
    ("button", "button"),
    ("header", "banner"),
    ("nav", "navigation"),
    ("main", "main"),
    ("aside", "complementary"),
    ("footer", "contentinfo"),
    ("form", "form"),
    ("dialog", "dialog"),
    ("table", "table"),
    ("tr", "row"),
    ("ul", "list"),
    ("ol", "list"),
    ("li", "listitem"),
    ("select", "combobox"),
    ("textarea", "textbox"),
    ("img", "img"),
    ("p", "paragraph"),
];

/// An element of a page, or a run of text: then without a tag, `inside` its words as written.
struct Node<'a> {
    tag: &'a str,
    /// Its attributes as written.
    inside: &'a str,
    parent: usize,
    /// The first node after it and all it holds.
    end: usize,
}

/// A page's elements in the order they are written.
pub struct Dom<'a>(Vec<Node<'a>>);

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Row {
    pub depth: usize,
    pub role: String,
    pub name: Option<String>,
    pub value: Option<String>,
    /// A field that hides what is typed: it has no `value` here.
    pub secret: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Outline {
    pub rows: Vec<Row>,
    /// Which of them a step acted on.
    pub targets: Vec<usize>,
}

/// Where a tag that begins `text` ends: a `>` may stand in a value.
fn tag_end(text: &str) -> usize {
    let mut quote = None;
    for (i, b) in text.bytes().enumerate() {
        match quote {
            Some(q) if q == b => quote = None,
            Some(_) => {}
            None if b == b'"' || b == b'\'' => quote = Some(b),
            None if b == b'>' => return i,
            None => {}
        }
    }
    text.len()
}

/// Each attribute with its value as written.
fn attributes(mut text: &str) -> impl Iterator<Item = (&str, &str)> {
    std::iter::from_fn(move || {
        text = text.trim_start_matches(|c: char| c.is_ascii_whitespace() || c == '/');
        if text.is_empty() {
            return None;
        }
        let end = text.find(|c: char| c.is_ascii_whitespace() || c == '=').unwrap_or(text.len());
        let (name, rest) = text.split_at(end.max(1).min(text.len()));
        let rest = rest.trim_start();
        let Some(value) = rest.strip_prefix('=').map(str::trim_start) else {
            text = rest;
            return Some((name, ""));
        };
        let quoted = value.chars().next().filter(|c| matches!(c, '"' | '\''));
        let (value, rest) = match quoted {
            Some(q) => value[1..].split_once(q).unwrap_or((&value[1..], "")),
            None => value.split_at(value.find(|c: char| c.is_ascii_whitespace()).unwrap_or(value.len())),
        };
        text = rest;
        Some((name, value))
    })
}

fn entity(name: &str) -> Option<char> {
    if let Some(number) = name.strip_prefix('#') {
        let hex = number.strip_prefix(['x', 'X']).map(|n| u32::from_str_radix(n, 16));
        return hex.unwrap_or_else(|| number.parse()).ok().and_then(char::from_u32);
    }
    // A browser writes a page's text itself, with no more of them than these.
    Some(match name {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => '\u{a0}',
        _ => return None,
    })
}

fn decoded(text: &str) -> Cow<'_, str> {
    if !text.contains('&') {
        return text.into();
    }
    let mut out = String::with_capacity(text.len());
    let mut parts = text.split('&');
    out.push_str(parts.next().unwrap_or_default());
    for part in parts {
        match part.split_once(';').and_then(|(name, rest)| Some((entity(name)?, rest))) {
            Some((c, rest)) => {
                out.push(c);
                out.push_str(rest);
            }
            None => {
                out.push('&');
                out.push_str(part);
            }
        }
    }
    out.into()
}

/// In one line, its end cut; None for no words.
fn clip(text: &str) -> Option<String> {
    let mut out = String::new();
    for word in text.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    if out.chars().nth(NAME).is_some() {
        out = out.chars().take(NAME - 1).chain(['…']).collect();
    }
    (!out.is_empty()).then_some(out)
}

impl<'a> Dom<'a> {
    pub fn read(html: &'a str) -> Dom<'a> {
        let node = |tag, inside, parent, end| Node {
            tag,
            inside,
            parent,
            end,
        };
        let mut all = vec![node("#", "", 0, 0)];
        // The innermost that is still open.
        let mut at = 0;
        let mut rest = html;
        while !rest.is_empty() {
            let here = all.len();
            let Some(tag) = rest.strip_prefix('<') else {
                let end = rest.find('<').unwrap_or(rest.len());
                all.push(node("", &rest[..end], at, here + 1));
                rest = &rest[end..];
                continue;
            };
            if let Some(comment) = tag.strip_prefix("!--") {
                rest = comment.split_once("-->").map_or("", |(_, rest)| rest);
                continue;
            }
            let end = tag_end(tag);
            let (tag, after) = (&tag[..end], tag.get(end + 1..).unwrap_or_default());
            if let Some(name) = tag.strip_prefix('/') {
                rest = after;
                let name = name.trim();
                let mut open = at;
                while open != 0 && all[open].tag != name {
                    open = all[open].parent;
                }
                // One that closes nothing says nothing; one that does closes all in it.
                while open != 0 && at != all[open].parent {
                    all[at].end = here;
                    at = all[at].parent;
                }
                continue;
            }
            if !tag.starts_with(|c: char| c.is_ascii_alphabetic()) {
                // A doctype, or a lone "<".
                let odd = tag.starts_with(['!', '?']);
                if !odd {
                    all.push(node("", "<", at, here + 1));
                }
                rest = if odd { after } else { &rest[1..] };
                continue;
            }
            let cut = tag.find(|c: char| c.is_ascii_whitespace() || c == '/').unwrap_or(tag.len());
            let (name, inside) = tag.split_at(cut);
            all.push(node(name, inside, at, here + 1));
            rest = after;
            if RAW.contains(&name) {
                let close = format!("</{name}");
                let end = rest.find(&close).unwrap_or(rest.len());
                if end > 0 {
                    all.push(node("", &rest[..end], here, here + 2));
                    all[here].end = here + 2;
                }
                let closed = &rest[end..];
                rest = closed.get(tag_end(closed) + 1..).unwrap_or_default();
            } else if !VOID.contains(&name) && !inside.ends_with('/') {
                at = here;
            }
        }
        let end = all.len();
        while at != 0 {
            all[at].end = end;
            at = all[at].parent;
        }
        all[0].end = end;
        Dom(all)
    }

    fn attr(&self, i: usize, name: &str) -> Option<Cow<'a, str>> {
        let node = &self.0[i];
        if node.tag.is_empty() {
            return None;
        }
        attributes(node.inside).find(|(n, _)| *n == name).map(|(_, v)| decoded(v))
    }

    /// Itself, then all it is in.
    fn up(&self, i: usize) -> impl Iterator<Item = usize> {
        std::iter::successors(Some(i), |i| Some(self.0[*i].parent)).take_while(|i| *i != 0)
    }

    /// The elements in it.
    fn within(&self, i: usize) -> impl Iterator<Item = usize> {
        (i + 1..self.0[i].end).filter(|i| !self.0[*i].tag.is_empty())
    }

    /// Its words, no more than name it.
    fn words(&self, i: usize) -> Option<String> {
        let mut words = String::new();
        for node in &self.0[i + 1..self.0[i].end] {
            if node.tag.is_empty() {
                words.push_str(&decoded(node.inside));
            }
            if words.len() > NAME * 16 {
                break;
            }
        }
        clip(&words)
    }

    fn kind(&self, i: usize) -> String {
        self.attr(i, "type").map_or("text".into(), |t| t.to_ascii_lowercase())
    }

    /// What it is, as the page says or its tag means; none for one that only holds others.
    fn role(&self, i: usize) -> Option<String> {
        let given = self.attr(i, "role");
        let given = given.as_deref().and_then(|r| r.split_whitespace().next());
        if let Some(role) = given.filter(|r| !matches!(*r, "presentation" | "none")) {
            return Some(role.into());
        }
        let role = match self.0[i].tag {
            tag if HEADINGS.contains(&tag) => "heading",
            "a" => return self.attr(i, "href").map(|_| "link".into()),
            "input" => match self.kind(i).as_str() {
                "hidden" => return None,
                "checkbox" => "checkbox",
                "radio" => "radio",
                "button" | "submit" | "reset" | "image" => "button",
                "search" => "searchbox",
                "range" => "slider",
                _ => "textbox",
            },
            "section" | "div" => return self.attr(i, "aria-label").map(|_| "region".into()),
            tag => ROLES.iter().find(|(t, _)| *t == tag)?.1,
        };
        Some(role.into())
    }

    fn name(&self, i: usize) -> Option<String> {
        if let Some(label) = self.attr(i, "aria-label").as_deref().and_then(clip) {
            return Some(label);
        }
        let tag = self.0[i].tag;
        if FIELDS.contains(&tag) {
            let id = self.attr(i, "id");
            let said = id.and_then(|id| {
                self.within(0)
                    .find(|l| self.0[*l].tag == "label" && self.attr(*l, "for").is_some_and(|f| f == id))
            });
            let label = said.or_else(|| self.up(i).find(|l| self.0[*l].tag == "label"));
            let button = || self.attr(i, "value").filter(|_| self.role(i).as_deref() == Some("button"));
            return label
                .and_then(|l| self.words(l))
                .or_else(|| button().as_deref().and_then(clip))
                .or_else(|| self.attr(i, "placeholder").as_deref().and_then(clip))
                .or_else(|| self.attr(i, "name").as_deref().and_then(clip));
        }
        match tag {
            "img" => self.attr(i, "alt").as_deref().and_then(clip),
            tag if HOLDS.contains(&tag) => None,
            _ => self.words(i),
        }
    }

    /// What a field holds, and whether that is hidden.
    fn value(&self, i: usize) -> (Option<String>, bool) {
        if self.0[i].tag != "input" {
            return (None, false);
        }
        match self.kind(i).as_str() {
            "password" => (None, true),
            "checkbox" | "radio" => (self.attr(i, "checked").map(|_| "checked".into()), false),
            "button" | "submit" | "reset" | "image" => (None, false),
            _ => (self.attr(i, "value").as_deref().and_then(clip), false),
        }
    }

    /// The page as lines, and which of them are what `selector` finds: itself, or the nearest it is in that has one.
    pub fn outline(&self, selector: Option<&str>) -> Outline {
        let body = self.within(0).find(|i| self.0[*i].tag == "body").unwrap_or(0);
        let mut out = Outline::default();
        // Which element each row is, and those open with a row of their own.
        let (mut of, mut open): (Vec<usize>, Vec<usize>) = (Vec::new(), Vec::new());
        let mut i = body;
        while i < self.0[body].end && out.rows.len() < ROWS {
            let here = i;
            let node = &self.0[here];
            i += 1;
            if node.tag.is_empty() {
                continue;
            }
            if SKIP.contains(&node.tag) || self.attr(here, "hidden").is_some() {
                i = node.end;
                continue;
            }
            let Some(role) = self.role(here) else { continue };
            while open.last().is_some_and(|o| self.0[*o].end <= here) {
                open.pop();
            }
            let name = self.name(here);
            // Of one named by its own words, what is in it says nothing more.
            let goes_on = name.is_none() || role == "listitem" || role == "row" || self.within(here).any(|i| self.acts(i));
            let (value, secret) = self.value(here);
            out.rows.push(Row {
                depth: open.len(),
                role,
                name,
                value,
                secret,
            });
            of.push(here);
            if goes_on {
                open.push(here);
            } else {
                i = node.end;
            }
        }
        let found = selector.and_then(Selector::read).into_iter().flat_map(|s| self.within(0).filter(move |i| s.finds(self, *i)));
        for el in found {
            let row = self.up(el).find_map(|i| of.binary_search(&i).ok());
            out.targets.extend(row.filter(|r| !out.targets.contains(r)));
        }
        out.targets.sort_unstable();
        out
    }

    fn acts(&self, i: usize) -> bool {
        let tag = self.0[i].tag;
        let link = tag == "a" && self.attr(i, "href").is_some();
        link || tag == "button" || FIELDS.contains(&tag) || HEADINGS.contains(&tag)
    }

    /// What a step acted on, as a person would say it ("Search", "Email"); none for what has no short name.
    pub fn named(&self, selector: &str) -> Option<String> {
        let selector = Selector::read(selector)?;
        let el = self.within(0).find(|i| selector.finds(self, *i))?;
        // A click lands on the icon in a button: the button names it.
        let presses = |i: &usize| {
            let tag = self.0[*i].tag;
            let link = tag == "a" && self.attr(*i, "href").is_some();
            link || FIELDS.contains(&tag)
                || matches!(tag, "button" | "label" | "summary" | "option")
                || self.attr(*i, "role").is_some()
        };
        let el = self.up(el).find(presses).unwrap_or(el);
        self.name(el).filter(|n| n.chars().nth(SHORT).is_none())
    }
}

/// One element's part of a selector.
#[derive(Debug, PartialEq)]
enum Is {
    Tag(String),
    /// An attribute, how its value compares, and with what.
    Attr(String, char, String),
    Class(String),
    Nth(usize),
}

#[derive(Debug, Default, PartialEq)]
struct Part {
    is: Vec<Is>,
    /// It stands right in the one before it (`>`), not just somewhere in it.
    child: bool,
}

/// The CSS selectors a computer writes down and agents mostly use. One that says more finds nothing.
#[derive(Debug, PartialEq)]
struct Selector(Vec<Vec<Part>>);

/// A name at the start of `text` with its escapes undone, and what follows it.
fn ident(text: &str) -> Option<(String, &str)> {
    let mut name = String::new();
    let mut rest = text;
    while let Some(c) = rest.chars().next() {
        if c == '\\' {
            rest = &rest[1..];
            let hex = rest.bytes().take(6).take_while(u8::is_ascii_hexdigit).count();
            if hex > 0 {
                name.push(u32::from_str_radix(&rest[..hex], 16).ok().and_then(char::from_u32)?);
                rest = &rest[hex..];
                rest = rest.strip_prefix(' ').unwrap_or(rest);
            } else {
                let c = rest.chars().next()?;
                name.push(c);
                rest = &rest[c.len_utf8()..];
            }
        } else if c.is_alphanumeric() || c == '-' || c == '_' || !c.is_ascii() {
            name.push(c);
            rest = &rest[c.len_utf8()..];
        } else {
            break;
        }
    }
    (!name.is_empty()).then_some((name, rest))
}

fn attribute(text: &str) -> Option<(Is, &str)> {
    let (name, rest) = ident(text.trim_start())?;
    let rest = rest.trim_start();
    if let Some(rest) = rest.strip_prefix(']') {
        return Some((Is::Attr(name, ' ', String::new()), rest));
    }
    let how = rest.chars().next()?;
    let rest = if how == '=' { rest } else { rest.get(1..)? };
    if !matches!(how, '=' | '^' | '$' | '*' | '~') {
        return None;
    }
    let rest = rest.strip_prefix('=')?.trim_start();
    let (value, rest) = match rest.chars().next()? {
        q @ ('"' | '\'') => {
            let mut value = String::new();
            let mut chars = rest[1..].char_indices();
            loop {
                match chars.next()? {
                    (i, c) if c == q => break (value, &rest[1 + i + 1..]),
                    (_, '\\') => value.push(chars.next()?.1),
                    (_, c) => value.push(c),
                }
            }
        }
        _ => ident(rest)?,
    };
    Some((Is::Attr(name, how, value), rest.trim_start().strip_prefix(']')?))
}

impl Selector {
    fn read(text: &str) -> Option<Selector> {
        let mut all = vec![vec![Part::default()]];
        let mut rest = text.trim();
        while let Some(c) = rest.chars().next() {
            let parts = all.last_mut()?;
            let part = parts.last_mut()?;
            if c.is_whitespace() || c == '>' || c == ',' {
                let next = rest.trim_start();
                let sign = next.chars().next().filter(|c| matches!(c, '>' | ','));
                rest = sign.map_or(next, |_| next[1..].trim_start());
                if part.is.is_empty() || rest.is_empty() {
                    return None;
                }
                match sign {
                    Some(',') => all.push(vec![Part::default()]),
                    sign => parts.push(Part {
                        is: Vec::new(),
                        child: sign.is_some(),
                    }),
                }
                continue;
            }
            let (is, after) = match c {
                '*' => (None, &rest[1..]),
                '#' => ident(&rest[1..]).map(|(id, rest)| (Some(Is::Attr("id".into(), '=', id)), rest))?,
                '.' => ident(&rest[1..]).map(|(class, rest)| (Some(Is::Class(class)), rest))?,
                '[' => attribute(&rest[1..]).map(|(is, rest)| (Some(is), rest))?,
                ':' => {
                    let (n, rest) = rest.strip_prefix(":nth-child(")?.split_once(')')?;
                    (Some(Is::Nth(n.trim().parse().ok()?)), rest)
                }
                _ => ident(rest).map(|(tag, rest)| (Some(Is::Tag(tag.to_ascii_lowercase())), rest))?,
            };
            part.is.push(is.unwrap_or(Is::Tag("*".into())));
            rest = after;
        }
        let whole = all.iter().flatten().all(|p| !p.is.is_empty());
        whole.then_some(Selector(all))
    }

    fn finds(&self, dom: &Dom<'_>, i: usize) -> bool {
        self.0.iter().any(|parts| fits(dom, i, parts))
    }
}

/// Whether the last of `parts` is this element and the others are around it.
fn fits(dom: &Dom<'_>, i: usize, parts: &[Part]) -> bool {
    let Some((last, before)) = parts.split_last() else {
        return true;
    };
    if !last.is.iter().all(|is| is_one(dom, i, is)) {
        return false;
    }
    if before.is_empty() {
        return true;
    }
    let mut around = dom.up(dom.0[i].parent);
    if last.child { around.next().is_some_and(|p| fits(dom, p, before)) } else { around.any(|p| fits(dom, p, before)) }
}

fn is_one(dom: &Dom<'_>, i: usize, is: &Is) -> bool {
    match is {
        Is::Tag(tag) => tag == "*" || dom.0[i].tag == tag,
        Is::Class(class) => dom.attr(i, "class").is_some_and(|c| c.split_whitespace().any(|c| c == class)),
        Is::Attr(name, how, value) => dom.attr(i, name).is_some_and(|has| match how {
            '=' => has == value.as_str(),
            '^' => !value.is_empty() && has.starts_with(value),
            '$' => !value.is_empty() && has.ends_with(value),
            '*' => !value.is_empty() && has.contains(value.as_str()),
            '~' => has.split_whitespace().any(|h| h == value),
            _ => true,
        }),
        Is::Nth(n) => {
            let parent = dom.0[i].parent;
            let mut at = parent + 1;
            let mut count = 0;
            while at <= i {
                count += usize::from(!dom.0[at].tag.is_empty());
                at = dom.0[at].end;
            }
            count == *n
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHOP: &str = r##"<!doctype html><html><head><title>Shop</title><script>if (a < b) { "</p>" }</script></head><body>
        <header><a href="/">Linen &amp; Co.</a><nav><a href="/shop">Shop</a><a>No link</a></nav></header>
        <main><!-- <h1>not here</h1> --><h1>Linen <em>shirt</em></h1><p title="a > b">$68.00</p>
        <div role="radiogroup" aria-label="Size"><input type="radio" aria-label="S"><input type="radio" aria-label="M" checked=""></div>
        <form><label for="mail">Email</label><input id="mail" value="ada@example.com">
        <label>Password <input type="password" value="hunter2" name="pw"></label>
        <input type="hidden" value="token"><button class="big buy" id="add:cart"><svg><path d="M0"></path></svg><span>Add to cart</span></button></form>
        <div hidden=""><button>Gone</button></div></main></body></html>"##;

    fn lines(outline: &Outline) -> Vec<String> {
        let line = |r: &Row| {
            let name = r.name.as_ref().map(|n| format!(" “{n}”")).unwrap_or_default();
            let value = r.value.as_ref().map(|v| format!(" = {v}")).unwrap_or_default();
            let secret = if r.secret { " (hidden)" } else { "" };
            format!("{}{}{name}{value}{secret}", "  ".repeat(r.depth), r.role)
        };
        outline.rows.iter().map(line).collect()
    }

    #[test]
    fn a_page_reads_as_a_person_reads_it() {
        let outline = Dom::read(SHOP).outline(Some("#mail"));
        let expect = [
            "banner",
            "  link “Linen & Co.”",
            "  navigation",
            "    link “Shop”",
            "main",
            "  heading “Linen shirt”",
            "  paragraph “$68.00”",
            "  radiogroup “Size”",
            "    radio “S”",
            "    radio “M” = checked",
            "  form",
            "    textbox “Email” = ada@example.com",
            "    textbox “Password” (hidden)",
            "    button “Add to cart”",
        ];
        assert_eq!(lines(&outline), expect);
        assert_eq!(outline.targets, [11]);
    }

    #[test]
    fn no_password_is_ever_read_out_of_a_page() {
        for field in [
            r#"<input type="password" value="hunter2">"#,
            r#"<input value="hunter2" type="PASSWORD" aria-label="Pin">"#,
            r#"<label>Pin<input type=password value=hunter2></label>"#,
        ] {
            let outline = Dom::read(field).outline(None);
            assert!(outline.rows.iter().all(|r| r.secret && r.value.is_none()), "{outline:?}");
            assert!(!format!("{outline:?}").contains("hunter2"));
        }
    }

    #[test]
    fn a_step_is_named_by_what_it_pressed() {
        let dom = Dom::read(SHOP);
        let named = |s: &str| dom.named(s);
        assert_eq!(named("#add\\:cart span").as_deref(), Some("Add to cart"));
        assert_eq!(named("form > button svg > path").as_deref(), Some("Add to cart"));
        assert_eq!(named(".buy.big").as_deref(), Some("Add to cart"));
        assert_eq!(named("input[name=\"pw\"]").as_deref(), Some("Password"));
        assert_eq!(named("nav > a:nth-child(1)").as_deref(), Some("Shop"));
        assert_eq!(named("header a[href^='/s'], h1").as_deref(), Some("Shop"));
        assert_eq!(named("body > button"), None);
        // What isn't understood finds nothing, and never something else.
        for odd in ["a:hover", "a + a", "", ">", "a,", "[", "[a", "a >", "text=Shop", ":nth-child(x)", "#", "a\\"] {
            assert_eq!(named(odd), None, "{odd}");
        }
    }

    #[test]
    fn a_broken_page_is_read_as_far_as_it_goes() {
        for html in ["", "<", "</", "<a", "<a href=\"x", "a < b", "</p>x", "<p>one<p>two", "<!--", "<script>", "<textarea>é", "&#xZ;&;&", "<a =b>"] {
            Dom::read(html).outline(Some("a"));
        }
        let deep = "<div>".repeat(200_000) + "<h1>Deep</h1>";
        assert_eq!(lines(&Dom::read(&deep).outline(None)), ["heading “Deep”"]);
        let many = "<p>x</p>".repeat(5_000);
        assert_eq!(Dom::read(&many).outline(None).rows.len(), ROWS);
    }

    #[test]
    fn long_words_are_cut_and_the_nearest_line_is_marked() {
        let html = format!("<main><p>{}</p><table><tr><td><b id=x>1</b></td></tr></table></main>", "é ".repeat(300));
        let outline = Dom::read(&html).outline(Some("#x"));
        assert_eq!(outline.rows[1].name.as_ref().map(|n| n.chars().count()), Some(NAME));
        assert_eq!(outline.rows[outline.targets[0]].role, "row");
    }
}
