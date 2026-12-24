//! A tool's input as a tree, for the cards that read what is in it: every field, in the order it was written.

use crate::json::{Json, quote};

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    /// As written, so nothing is rounded.
    Number(String),
    Text(String),
    List(Vec<Value>),
    Map(Vec<(String, Value)>),
}

impl Value {
    pub fn read(text: &str) -> Option<Self> {
        Json::parse_str(text).map(Self::of)
    }

    fn of(json: Json) -> Self {
        if let Some(text) = json.str() {
            return Self::Text(text.into_owned());
        }
        if let Some(yes) = json.bool() {
            return Self::Bool(yes);
        }
        if let Some(items) = json.items() {
            return Self::List(items.map(Self::of).collect());
        }
        let Some(entries) = json.entries() else {
            return if json.is_null() {
                Self::Null
            } else {
                Self::Number(json.raw().into())
            };
        };
        let mut fields: Vec<(String, Value)> = Vec::new();
        for (key, value) in entries {
            let key = if key.contains('\\') {
                Json::parse_str(&format!("\"{key}\""))
                    .and_then(|k| k.str().map(String::from))
                    .unwrap_or_else(|| key.into())
            } else {
                key.into()
            };
            // One name given twice holds what came last, as the tool that runs with it reads it.
            match fields.iter_mut().find(|(k, _)| *k == key) {
                Some(field) => field.1 = Self::of(value),
                None => fields.push((key, Self::of(value))),
            }
        }
        Self::Map(fields)
    }

    pub fn text(&self) -> Option<&str> {
        match self {
            Self::Text(t) => Some(t),
            _ => None,
        }
    }

    pub fn get(&self, name: &str) -> Option<&Value> {
        match self {
            Self::Map(fields) => fields.iter().find(|(k, _)| k == name).map(|(_, v)| v),
            _ => None,
        }
    }

    /// Two spaces to a level, as the cards show an input whole.
    pub fn pretty(&self) -> String {
        let mut out = String::new();
        self.write(&mut out, 0);
        out
    }

    fn write(&self, out: &mut String, depth: usize) {
        let line = |out: &mut String, depth: usize| {
            out.push('\n');
            out.extend(std::iter::repeat_n("  ", depth));
        };
        match self {
            Self::Null => out.push_str("null"),
            Self::Bool(yes) => out.push_str(if *yes { "true" } else { "false" }),
            Self::Number(n) => out.push_str(n),
            Self::Text(t) => quote(out, t),
            Self::List(of) if of.is_empty() => out.push_str("[]"),
            Self::Map(of) if of.is_empty() => out.push_str("{}"),
            Self::List(of) => {
                for (i, item) in of.iter().enumerate() {
                    out.push(if i == 0 { '[' } else { ',' });
                    line(out, depth + 1);
                    item.write(out, depth + 1);
                }
                line(out, depth);
                out.push(']');
            }
            Self::Map(of) => {
                for (i, (key, value)) in of.iter().enumerate() {
                    out.push(if i == 0 { '{' } else { ',' });
                    line(out, depth + 1);
                    quote(out, key);
                    out.push_str(": ");
                    value.write(out, depth + 1);
                }
                line(out, depth);
                out.push('}');
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Value;

    #[test]
    fn reads_every_field_and_writes_it_back() {
        let v = Value::read(r#"{"a":[1.50,null,true],"b":{},"c":"x\n\"y\"","d":[]}"#).unwrap();
        assert_eq!(
            v.get("a")
                .map(|a| matches!(a, Value::List(l) if l.len() == 3)),
            Some(true)
        );
        assert_eq!(
            v.pretty(),
            "{\n  \"a\": [\n    1.50,\n    null,\n    true\n  ],\n  \"b\": {},\n  \"c\": \"x\\n\\\"y\\\"\",\n  \"d\": []\n}"
        );
        assert_eq!(Value::read(&v.pretty()), Some(v));
    }

    /// A card that showed the first of two would approve one thing and run another.
    #[test]
    fn a_name_given_twice_holds_the_last_however_it_is_written() {
        let v = Value::read(r#"{"to":"ana","n":1,"\u0074o":"eve"}"#).unwrap();
        assert_eq!(v.get("to").and_then(Value::text), Some("eve"));
        assert_eq!(v, Value::read(r#"{"to":"eve","n":1}"#).unwrap());
        assert_eq!(Value::read("{"), None);
    }
}
