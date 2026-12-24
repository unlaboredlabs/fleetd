//! The hub's shapes, each written once: the struct, how it is read from JSON, and the list of its fields that a test
//! holds against the schemas the hub publishes (tests/schema.rs), so a drift fails there rather than on a screen.
use crate::json::Json;

/// A type read from JSON. What can't be read is `None`: a required field takes its struct with it, an optional one is
/// as good as absent, and a list goes on without the item.
pub trait Wire: Sized {
    fn wire(j: Json<'_>) -> Option<Self>;
    /// The value for a field that isn't there; `None` when it has to be.
    fn absent() -> Option<Self> {
        None
    }
    /// What the schema must say for this type to read it.
    fn shape() -> Shape;
}

#[derive(Clone, Debug)]
pub enum Shape {
    Str,
    Int,
    Num,
    Bool,
    Time,
    /// Kept or walked as it is.
    Any,
    /// May be missing.
    Opt(Box<Shape>),
    List(Box<Shape>),
    /// A schema definition, and the fields read of it.
    Obj(&'static str, fn() -> Vec<(&'static str, Shape)>),
    /// The words of an enum this app acts on; any other is kept as it came.
    Names(&'static str, &'static [&'static str]),
}

impl Wire for String {
    fn wire(j: Json<'_>) -> Option<Self> {
        j.str().map(Into::into)
    }
    fn shape() -> Shape {
        Shape::Str
    }
}

impl Wire for u64 {
    fn wire(j: Json<'_>) -> Option<Self> {
        j.u64()
    }
    fn shape() -> Shape {
        Shape::Int
    }
}

impl Wire for u32 {
    fn wire(j: Json<'_>) -> Option<Self> {
        j.u64().map(|n| n.min(u32::MAX as u64) as u32)
    }
    fn shape() -> Shape {
        Shape::Int
    }
}

impl Wire for i64 {
    fn wire(j: Json<'_>) -> Option<Self> {
        j.f64().map(|n| n as i64)
    }
    fn shape() -> Shape {
        Shape::Int
    }
}

impl Wire for f64 {
    fn wire(j: Json<'_>) -> Option<Self> {
        j.f64()
    }
    fn shape() -> Shape {
        Shape::Num
    }
}

/// Absent is false.
impl Wire for bool {
    fn wire(j: Json<'_>) -> Option<Self> {
        j.bool()
    }
    fn absent() -> Option<Self> {
        Some(false)
    }
    fn shape() -> Shape {
        Shape::Opt(Box::new(Shape::Bool))
    }
}

impl<T: Wire> Wire for Option<T> {
    fn wire(j: Json<'_>) -> Option<Self> {
        Some(T::wire(j))
    }
    fn absent() -> Option<Self> {
        Some(None)
    }
    fn shape() -> Shape {
        Shape::Opt(Box::new(T::shape()))
    }
}

/// Absent is empty; an item that can't be read is left out.
impl<T: Wire> Wire for Vec<T> {
    fn wire(j: Json<'_>) -> Option<Self> {
        Some(j.items()?.filter_map(T::wire).collect())
    }
    fn absent() -> Option<Self> {
        Some(Vec::new())
    }
    fn shape() -> Shape {
        Shape::Opt(Box::new(Shape::List(Box::new(T::shape()))))
    }
}

impl<T: Wire> Wire for Box<T> {
    fn wire(j: Json<'_>) -> Option<Self> {
        T::wire(j).map(Box::new)
    }
    fn absent() -> Option<Self> {
        T::absent().map(Box::new)
    }
    fn shape() -> Shape {
        T::shape()
    }
}

/// A value kept as the hub wrote it, for what this build doesn't know.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Raw(pub Box<str>);

impl Raw {
    pub fn json(&self) -> Json<'_> {
        Json::parse_str(&self.0).unwrap_or(Json::NULL)
    }
}

impl Wire for Raw {
    fn wire(j: Json<'_>) -> Option<Self> {
        Some(Raw(j.raw().into()))
    }
    fn shape() -> Shape {
        Shape::Any
    }
}

/// A moment, in ms since 1970, UTC.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Time(pub i64);

impl Time {
    pub fn now() -> Self {
        Time(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_millis() as i64),
        )
    }

    /// `2026-12-24T14:17:15.311Z`, or with an offset in place of the `Z`.
    pub fn parse(s: &str) -> Option<Self> {
        let b = s.as_bytes();
        let num = |from: usize, to: usize| {
            b.get(from..to)?.iter().try_fold(0i64, |n, c| {
                c.is_ascii_digit().then(|| n * 10 + (c - b'0') as i64)
            })
        };
        let sep = |at: usize, c: u8| (*b.get(at)?).eq_ignore_ascii_case(&c).then_some(());
        let (y, mo, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
        let (h, mi, sec) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
        sep(4, b'-')
            .and(sep(7, b'-'))
            .and(sep(13, b':'))
            .and(sep(16, b':'))?;
        if !matches!(b[10], b'T' | b't' | b' ')
            || !(1..=12).contains(&mo)
            || !(1..=31).contains(&d)
            || h > 23
            || mi > 59
            || sec > 60
        {
            return None;
        }
        let mut at = 19;
        let mut ms = 0;
        if b.get(at) == Some(&b'.') {
            let digits = b[at + 1..]
                .iter()
                .take_while(|c| c.is_ascii_digit())
                .count();
            for i in 0..3 {
                ms = ms * 10
                    + if i < digits {
                        (b[at + 1 + i] - b'0') as i64
                    } else {
                        0
                    };
            }
            at += 1 + digits;
        }
        let offset = match *b.get(at)? {
            b'Z' | b'z' if b.len() == at + 1 => 0,
            sign @ (b'+' | b'-') if b.len() == at + 6 => {
                (num(at + 1, at + 3)? * 60 + num(at + 4, at + 6)?)
                    * if sign == b'-' { -1 } else { 1 }
            }
            _ => return None,
        };
        // Days since 1970 of a civil date (Howard Hinnant's days_from_civil).
        let y = if mo <= 2 { y - 1 } else { y };
        let doy = (153 * ((mo + 9) % 12) + 2) / 5 + d - 1;
        let days =
            y * 365 + y.div_euclid(4) - y.div_euclid(100) + y.div_euclid(400) + doy - 719_468;
        Some(Time(
            (((days * 24 + h) * 60 + mi - offset) * 60 + sec) * 1000 + ms,
        ))
    }
}

impl Wire for Time {
    fn wire(j: Json<'_>) -> Option<Self> {
        Time::parse(&j.str()?)
    }
    /// Long ago: a missing time costs a bot its place in the list, not its row.
    fn absent() -> Option<Self> {
        Some(Time(0))
    }
    fn shape() -> Shape {
        Shape::Time
    }
}

/// `wire! { Name = "SchemaDef" { field "jsonKey": Type, … } }`: the struct, and its `Wire`.
#[macro_export]
macro_rules! wire {
    ($($(#[$m:meta])* $name:ident = $def:literal { $($(#[$fm:meta])* $f:ident $key:literal : $t:ty),* $(,)? })*) => {$(
        $(#[$m])*
        #[derive(Clone, Debug, PartialEq)]
        pub struct $name { $($(#[$fm])* pub $f: $t),* }
        impl $crate::wire::Wire for $name {
            fn wire(j: $crate::json::Json<'_>) -> Option<Self> {
                $(let mut $f: Option<$t> = None;)*
                for (key, value) in j.entries()? {
                    match key {
                        $($key => $f = <$t as $crate::wire::Wire>::wire(value),)*
                        _ => {}
                    }
                }
                Some(Self { $($f: match $f { Some(v) => v, None => <$t as $crate::wire::Wire>::absent()? }),* })
            }
            fn shape() -> $crate::wire::Shape {
                $crate::wire::Shape::Obj($def, || vec![$(($key, <$t as $crate::wire::Wire>::shape())),*])
            }
        }
    )*};
}

/// `names! { Name = "SchemaDef" { Variant "word", … } }`: an open enum, any other word kept in `Other`.
#[macro_export]
macro_rules! names {
    ($($(#[$m:meta])* $name:ident = $def:literal { $($v:ident $word:literal),* $(,)? })*) => {$(
        $(#[$m])*
        #[derive(Clone, Debug, PartialEq, Eq)]
        pub enum $name { $($v,)* Other(Box<str>) }
        impl $name {
            pub fn as_str(&self) -> &str {
                match self { $($name::$v => $word,)* $name::Other(w) => w }
            }
        }
        impl $crate::wire::Wire for $name {
            fn wire(j: $crate::json::Json<'_>) -> Option<Self> {
                Some(match &*j.str()? { $($word => $name::$v,)* w => $name::Other(w.into()) })
            }
            fn shape() -> $crate::wire::Shape {
                $crate::wire::Shape::Names($def, &[$($word),*])
            }
        }
    )*};
}

#[cfg(test)]
mod tests {
    use super::*;

    wire! { Thing = "Thing" { id "id": String, at "at": Option<Time>, tags "tags": Vec<u32>, on "on": bool } }
    names! { Colour = "Colour" { Red "red" } }

    #[test]
    fn keeps_what_it_can_read() {
        let read = |s: &str| Json::parse_str(s).and_then(Thing::wire);
        let t = read(r#"{"id":"a","new":{"x":[1]},"at":"nonsense","tags":[1,"x",3]}"#).unwrap();
        assert_eq!(
            (t.id.as_str(), t.at, t.tags, t.on),
            ("a", None, vec![1, 3], false)
        );
        assert!(read(r#"{"on":true}"#).is_none() && read("[]").is_none());
        assert_eq!(
            Json::parse_str("\"mauve\"")
                .and_then(Colour::wire)
                .unwrap()
                .as_str(),
            "mauve"
        );
    }

    #[test]
    fn times() {
        assert_eq!(Time::parse("1970-01-01T00:00:00Z"), Some(Time(0)));
        assert_eq!(
            Time::parse("2026-12-24T14:17:15.311Z"),
            Some(Time(1_798_121_835_311))
        );
        assert_eq!(
            Time::parse("2024-02-29T23:59:59.5+01:30"),
            Some(Time(1_709_245_799_500))
        );
        for bad in [
            "",
            "2026",
            "2026-13-01T00:00:00Z",
            "2026-12-24T14:17:15",
            "2026-12-24T14:17:15.311Zx",
            "2026-12-24T14:17:15é",
        ] {
            assert_eq!(Time::parse(bad), None, "{bad}");
        }
    }
}
