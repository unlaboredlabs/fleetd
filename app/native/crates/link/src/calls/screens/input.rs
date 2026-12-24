//! What a person does to a screen they have in control, as the hub passes it on.

use crate::json::Obj;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Button {
    Left,
    Middle,
    Right,
}

/// Places are in the pixels of the pictures (`Live::width`). `mods`: Alt 1, Ctrl 2, Meta 4, Shift 8.
#[derive(Clone, Debug, PartialEq)]
pub enum Input {
    Move {
        x: i32,
        y: i32,
        /// Held down as it moves.
        button: Option<Button>,
        mods: u8,
    },
    Press {
        down: bool,
        x: i32,
        y: i32,
        button: Button,
        clicks: u8,
        mods: u8,
    },
    Wheel {
        x: i32,
        y: i32,
        dx: f32,
        dy: f32,
        mods: u8,
    },
    /// A key by the browser's names for it; `text` for one that types.
    Key {
        down: bool,
        key: String,
        code: String,
        mods: u8,
        text: Option<String>,
    },
    /// Pasted, or written by an input method.
    Text(String),
    Go(String),
    Back,
    Forward,
    Reload,
}

/// A text as long as the hub takes.
const TEXT_MOST: usize = 10_000;

impl Input {
    pub(super) fn json(&self) -> String {
        let kind = |kind| Obj::new().str("kind", kind);
        let mouse = |action, x: i32, y: i32, mods: u8| {
            kind("mouse")
                .str("action", action)
                .raw("x", &x.to_string())
                .raw("y", &y.to_string())
                .maybe((mods != 0).then_some(mods), |o, m| o.num("modifiers", m.into()))
        };
        let name = |button| match button {
            Button::Left => "left",
            Button::Middle => "middle",
            Button::Right => "right",
        };
        match self {
            Input::Move { x, y, button, mods } => {
                mouse("moved", *x, *y, *mods).maybe(*button, |o, b| o.str("button", name(b)))
            }
            Input::Press {
                down,
                x,
                y,
                button,
                clicks,
                mods,
            } => mouse(if *down { "pressed" } else { "released" }, *x, *y, *mods)
                .str("button", name(*button))
                .num("clickCount", (*clicks).min(3).into()),
            Input::Wheel { x, y, dx, dy, mods } => mouse("wheel", *x, *y, *mods)
                .raw("deltaX", &dx.to_string())
                .raw("deltaY", &dy.to_string()),
            Input::Key {
                down,
                key,
                code,
                mods,
                text,
            } => kind("key")
                .str("action", if *down { "down" } else { "up" })
                .str("key", key)
                .maybe((!code.is_empty()).then_some(code), |o, c| o.str("code", c))
                .maybe((*mods != 0).then_some(*mods), |o, m| o.num("modifiers", m.into()))
                .maybe(text.as_deref(), |o, t| o.str("text", t)),
            Input::Text(text) => {
                let end = text.char_indices().nth(TEXT_MOST).map_or(text.len(), |c| c.0);
                kind("text").str("text", &text[..end])
            }
            Input::Go(url) => kind("navigate").str("url", url),
            Input::Back => kind("back"),
            Input::Forward => kind("forward"),
            Input::Reload => kind("reload"),
        }
        .end()
    }
}
