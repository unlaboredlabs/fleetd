//! JSON as it came: a value is a slice of the frame it arrived in, checked once and then walked in place. Nothing is
//! copied until a field is kept, so a frame no one reads costs one pass over its bytes.
use std::borrow::Cow;

/// One JSON value, already checked to be whole and well formed.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Json<'a>(&'a str);

/// Deeper than anything the hub sends; a frame past it is refused rather than walked.
const DEPTH: u32 = 128;

impl<'a> Json<'a> {
    pub const NULL: Json<'static> = Json("null");

    /// The value `bytes` holds, or `None` when they aren't exactly one JSON value.
    pub fn parse(bytes: &'a [u8]) -> Option<Self> {
        Self::parse_str(std::str::from_utf8(bytes).ok()?)
    }

    pub fn parse_str(text: &'a str) -> Option<Self> {
        let b = text.as_bytes();
        let start = space(b, 0);
        let end = check(b, start, 0).ok()?;
        (space(b, end) == b.len()).then(|| Json(&text[start..end]))
    }

    /// Where a text that `parse_str` refused stops being JSON; `None` when it only ends too soon.
    pub fn fault(text: &str) -> Option<usize> {
        let b = text.as_bytes();
        let at = check(b, space(b, 0), 0).map_or_else(|at| at, |end| space(b, end));
        (at < b.len()).then_some(at)
    }

    /// The value's own text.
    pub fn raw(self) -> &'a str {
        self.0
    }

    pub fn is_null(self) -> bool {
        self.0 == "null"
    }

    /// An object's fields in order; `None` when it isn't one. A name with an escape in it is given as written.
    pub fn entries(self) -> Option<Entries<'a>> {
        self.0.starts_with('{').then_some(Entries {
            text: self.0,
            at: 1,
        })
    }

    /// An array's items; `None` when it isn't one.
    pub fn items(self) -> Option<Items<'a>> {
        self.0.starts_with('[').then_some(Items {
            text: self.0,
            at: 1,
        })
    }

    pub fn get(self, key: &str) -> Option<Json<'a>> {
        self.entries()?.find(|(k, _)| *k == key).map(|(_, v)| v)
    }

    pub fn str(self) -> Option<Cow<'a, str>> {
        let inner = self.0.strip_prefix('"')?.strip_suffix('"')?;
        Some(if inner.as_bytes().contains(&b'\\') {
            Cow::Owned(unescape(inner))
        } else {
            Cow::Borrowed(inner)
        })
    }

    pub fn bool(self) -> Option<bool> {
        match self.0 {
            "true" => Some(true),
            "false" => Some(false),
            _ => None,
        }
    }

    pub fn f64(self) -> Option<f64> {
        if !matches!(self.0.as_bytes().first(), Some(b'-' | b'0'..=b'9')) {
            return None;
        }
        self.0.parse().ok()
    }

    /// A whole number, 0 or more, that a double holds exactly.
    pub fn u64(self) -> Option<u64> {
        if let Ok(n) = self.0.parse::<u64>() {
            return Some(n);
        }
        let n = self.f64()?;
        (n >= 0.0 && n.fract() == 0.0 && n <= 9_007_199_254_740_991.0).then_some(n as u64)
    }
}

/// Past any white space from `i`.
fn space(b: &[u8], mut i: usize) -> usize {
    while matches!(b.get(i), Some(b' ' | b'\n' | b'\r' | b'\t')) {
        i += 1;
    }
    i
}

const ONES: u64 = 0x0101_0101_0101_0101;
const HIGHS: u64 = 0x8080_8080_8080_8080;

/// From inside a string to its next quote, backslash or control character, eight bytes at a time.
#[inline]
fn plain(b: &[u8], mut i: usize) -> usize {
    let zero = |v: u64| v.wrapping_sub(ONES) & !v & HIGHS;
    while let Some(chunk) = b.get(i..i + 8) {
        let v = u64::from_le_bytes(chunk.try_into().unwrap_or([0; 8]));
        let hit = zero(v ^ (ONES * b'"' as u64))
            | zero(v ^ (ONES * b'\\' as u64))
            | (v.wrapping_sub(ONES * 0x20) & !v & HIGHS);
        if hit != 0 {
            return i + (hit.trailing_zeros() / 8) as usize;
        }
        i += 8;
    }
    while b
        .get(i)
        .is_some_and(|c| *c != b'"' && *c != b'\\' && *c >= 0x20)
    {
        i += 1;
    }
    i
}

/// A string from its opening quote to past its closing one. An error, here and below, is where the text stops being JSON.
fn check_string(b: &[u8], mut i: usize) -> Result<usize, usize> {
    i += 1;
    loop {
        i = plain(b, i);
        match b.get(i).ok_or(i)? {
            b'"' => return Ok(i + 1),
            b'\\' => match b.get(i + 1).ok_or(i + 1)? {
                b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => i += 2,
                b'u' if b
                    .get(i + 2..i + 6)
                    .ok_or(b.len())?
                    .iter()
                    .all(u8::is_ascii_hexdigit) =>
                {
                    i += 6
                }
                _ => return Err(i),
            },
            _ => return Err(i),
        }
    }
}

fn check_number(b: &[u8], mut i: usize) -> Result<usize, usize> {
    let digits = |mut i: usize| {
        let from = i;
        while matches!(b.get(i), Some(b'0'..=b'9')) {
            i += 1;
        }
        if i > from { Ok(i) } else { Err(i) }
    };
    if b.get(i) == Some(&b'-') {
        i += 1;
    }
    i = if b.get(i) == Some(&b'0') {
        i + 1
    } else {
        digits(i)?
    };
    if b.get(i) == Some(&b'.') {
        i = digits(i + 1)?;
    }
    if matches!(b.get(i), Some(b'e' | b'E')) {
        i += 1;
        if matches!(b.get(i), Some(b'+' | b'-')) {
            i += 1;
        }
        i = digits(i)?;
    }
    Ok(i)
}

/// The end of the well-formed value at `i`.
fn check(b: &[u8], i: usize, depth: u32) -> Result<usize, usize> {
    let word = |w: &[u8]| b[i..].starts_with(w).then_some(i + w.len()).ok_or(i);
    match b.get(i).ok_or(i)? {
        b'"' => check_string(b, i),
        b't' => word(b"true"),
        b'f' => word(b"false"),
        b'n' => word(b"null"),
        open @ (b'{' | b'[') => {
            if depth == DEPTH {
                return Err(i);
            }
            let object = *open == b'{';
            let close = if object { b'}' } else { b']' };
            let mut i = space(b, i + 1);
            if b.get(i) == Some(&close) {
                return Ok(i + 1);
            }
            loop {
                if object {
                    if b.get(i) != Some(&b'"') {
                        return Err(i);
                    }
                    i = space(b, check_string(b, i)?);
                    if b.get(i) != Some(&b':') {
                        return Err(i);
                    }
                    i = space(b, i + 1);
                }
                i = space(b, check(b, i, depth + 1)?);
                match b.get(i).ok_or(i)? {
                    b',' => i = space(b, i + 1),
                    c if *c == close => return Ok(i + 1),
                    _ => return Err(i),
                }
            }
        }
        _ => check_number(b, i),
    }
}

/// Past a string already checked, from its opening quote.
fn skip_string(b: &[u8], mut i: usize) -> usize {
    i += 1;
    loop {
        i = plain(b, i);
        match b.get(i) {
            Some(b'\\') => i += 2,
            Some(b'"') => return i + 1,
            Some(_) => i += 1,
            None => return b.len(),
        }
    }
}

/// Past the value at `i`, already checked.
fn skip(b: &[u8], mut i: usize) -> usize {
    match b.get(i) {
        Some(b'"') => skip_string(b, i),
        Some(b'{' | b'[') => {
            let mut open = 0u32;
            while let Some(c) = b.get(i) {
                match c {
                    b'"' => {
                        i = skip_string(b, i);
                        continue;
                    }
                    b'{' | b'[' => open += 1,
                    b'}' | b']' => {
                        open -= 1;
                        if open == 0 {
                            return i + 1;
                        }
                    }
                    _ => {}
                }
                i += 1;
            }
            b.len()
        }
        _ => {
            while b
                .get(i)
                .is_some_and(|c| !matches!(c, b',' | b'}' | b']' | b' ' | b'\n' | b'\r' | b'\t'))
            {
                i += 1;
            }
            i
        }
    }
}

/// To the next item of a container: past white space and one comma; `None` at its end.
fn next(b: &[u8], at: usize) -> Option<usize> {
    let mut i = space(b, at);
    if b.get(i) == Some(&b',') {
        i = space(b, i + 1);
    }
    (i < b.len() && !matches!(b[i], b'}' | b']')).then_some(i)
}

pub struct Entries<'a> {
    text: &'a str,
    at: usize,
}

impl<'a> Iterator for Entries<'a> {
    type Item = (&'a str, Json<'a>);
    fn next(&mut self) -> Option<Self::Item> {
        let b = self.text.as_bytes();
        let key = next(b, self.at)?;
        let key_end = skip_string(b, key);
        let value = space(b, space(b, key_end) + 1);
        self.at = skip(b, value);
        Some((
            self.text.get(key + 1..key_end - 1)?,
            Json(self.text.get(value..self.at)?),
        ))
    }
}

pub struct Items<'a> {
    text: &'a str,
    at: usize,
}

impl<'a> Iterator for Items<'a> {
    type Item = Json<'a>;
    fn next(&mut self) -> Option<Self::Item> {
        let b = self.text.as_bytes();
        let from = next(b, self.at)?;
        self.at = skip(b, from);
        self.text.get(from..self.at).map(Json)
    }
}

/// A checked string's text; half a surrogate pair reads as U+FFFD, one UTF-16 unit as it was.
fn unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    let hex = |s: &str| s.get(..4).and_then(|h| u32::from_str_radix(h, 16).ok());
    while let Some(at) = rest.find('\\') {
        out.push_str(&rest[..at]);
        let code = rest.as_bytes().get(at + 1).copied().unwrap_or(b'\\');
        rest = rest.get(at + 2..).unwrap_or("");
        match code {
            b'n' => out.push('\n'),
            b't' => out.push('\t'),
            b'r' => out.push('\r'),
            b'b' => out.push('\u{8}'),
            b'f' => out.push('\u{c}'),
            b'u' => {
                let unit = hex(rest).unwrap_or(0xFFFD);
                rest = rest.get(4..).unwrap_or("");
                let low = rest
                    .strip_prefix("\\u")
                    .and_then(hex)
                    .filter(|l| (0xDC00..0xE000).contains(l));
                match (unit, low) {
                    (0xD800..=0xDBFF, Some(low)) => {
                        out.push(
                            char::from_u32(0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00))
                                .unwrap_or('\u{FFFD}'),
                        );
                        rest = &rest[6..];
                    }
                    _ => out.push(char::from_u32(unit).unwrap_or('\u{FFFD}')),
                }
            }
            other => out.push(other as char),
        }
    }
    out.push_str(rest);
    out
}

/// `text` as a JSON string, quotes and all, onto `out`.
pub fn quote(out: &mut String, text: &str) {
    out.push('"');
    let mut from = 0;
    for (i, c) in text.bytes().enumerate() {
        if c >= 0x20 && c != b'"' && c != b'\\' {
            continue;
        }
        out.push_str(&text[from..i]);
        from = i + 1;
        match c {
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            b'\n' => out.push_str("\\n"),
            b'\r' => out.push_str("\\r"),
            b'\t' => out.push_str("\\t"),
            c => {
                const HEX: &[u8; 16] = b"0123456789abcdef";
                out.push_str("\\u00");
                out.push(HEX[(c >> 4) as usize] as char);
                out.push(HEX[(c & 15) as usize] as char);
            }
        }
    }
    out.push_str(&text[from..]);
    out.push('"');
}

/// An object being written.
pub struct Obj(String);

impl Default for Obj {
    fn default() -> Self {
        Self::new()
    }
}

impl Obj {
    pub fn new() -> Self {
        Obj(String::from("{"))
    }
    fn key(&mut self, key: &str) -> &mut String {
        if self.0.len() > 1 {
            self.0.push(',');
        }
        quote(&mut self.0, key);
        self.0.push(':');
        &mut self.0
    }
    pub fn str(mut self, key: &str, value: &str) -> Self {
        quote(self.key(key), value);
        self
    }
    pub fn num(self, key: &str, value: u64) -> Self {
        self.raw(key, &value.to_string())
    }
    pub fn bool(self, key: &str, value: bool) -> Self {
        self.raw(key, if value { "true" } else { "false" })
    }
    /// `value` is JSON already.
    pub fn raw(mut self, key: &str, value: &str) -> Self {
        self.key(key).push_str(value);
        self
    }
    pub fn strs<'a>(mut self, key: &str, values: impl IntoIterator<Item = &'a str>) -> Self {
        let out = self.key(key);
        out.push('[');
        for (i, v) in values.into_iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            quote(out, v);
        }
        out.push(']');
        self
    }
    /// `f` when there is a value, and nothing otherwise.
    pub fn maybe<T>(self, value: Option<T>, f: impl FnOnce(Self, T) -> Self) -> Self {
        match value {
            Some(v) => f(self, v),
            None => self,
        }
    }
    pub fn end(mut self) -> String {
        self.0.push('}');
        self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn walks_what_it_checked() {
        let text = r#" {"a" : [1, {"b":"x\"y"}, "}]"], "n":-1.5e3,"t":"\ud83d\ude00 \ud83d z\u0041\n","e":{},"l":[]} "#;
        let j = Json::parse(text.as_bytes()).unwrap();
        let keys: Vec<_> = j.entries().unwrap().map(|(k, _)| k).collect();
        assert_eq!(keys, ["a", "n", "t", "e", "l"]);
        let items: Vec<_> = j.get("a").unwrap().items().unwrap().collect();
        assert_eq!(items[0].u64(), Some(1));
        assert_eq!(items[1].get("b").unwrap().str().unwrap(), "x\"y");
        assert_eq!(items[2].str().unwrap(), "}]");
        assert_eq!(j.get("n").unwrap().f64(), Some(-1500.0));
        assert_eq!(j.get("t").unwrap().str().unwrap(), "😀 \u{FFFD} zA\n");
        assert_eq!(j.get("e").unwrap().entries().unwrap().count(), 0);
        assert_eq!(j.get("l").unwrap().items().unwrap().count(), 0);
        let mut out = String::new();
        quote(&mut out, "a\"\\\n\u{1}é");
        assert_eq!(
            Json::parse_str(&out).unwrap().str().unwrap(),
            "a\"\\\n\u{1}é"
        );
    }

    #[test]
    fn refuses_what_is_not_json() {
        let deep = "[".repeat(100_000);
        for bad in [
            "",
            "{",
            "[1,]",
            "{\"a\"}",
            "{\"a\":1,}",
            "01",
            "1.",
            "tru",
            "\"a",
            "\"\\x\"",
            "\"\n\"",
            "{} {}",
            "nul",
            "-",
            &deep,
        ] {
            assert_eq!(Json::parse(bad.as_bytes()), None, "{bad:.20}");
        }
        assert_eq!(Json::parse(&[b'"', 0xff, b'"']), None);
        let at = [
            ("{\"a\":1,}", 7),
            ("[1 2]", 3),
            ("{} {}", 3),
            ("{\"a\": tru}", 6),
            ("[01]", 2),
        ];
        for (text, at) in at {
            assert_eq!(Json::fault(text), Some(at), "{text}");
        }
        assert_eq!(Json::fault("{\"a\": [1,"), None);
    }
}
