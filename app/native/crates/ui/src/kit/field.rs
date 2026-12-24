//! A labelled text field: its name above, a line about it or what is wrong with it below.
//!
//! ```ignore
//! field(cx, "signin.address", "Workspace address", &s.form.address, |s| &mut s.form.address)
//!     .mono()
//!     .placeholder("http://127.0.0.1:4790")
//!     .on_submit(|s, tx| s.connect(tx))
//!     .build()
//! ```

use rune::{Cx, El, TextEdit, Tx, col, text, text_input};

use crate::State;
use crate::theme::{self, Theme, Weight};

pub struct Field {
    t: &'static Theme,
    key: &'static str,
    label: String,
    input: El,
    describe: Option<String>,
    error: Option<String>,
    disabled: bool,
    rows: Option<(f32, f32)>,
}

/// `key` names the field in the window (`tx.focus(key, true)`); `at` is where its text lives in the state. A secret's
/// `TextEdit` is made with `.secure()`, which hides it, keeps it from being copied and wipes it.
pub fn field(
    cx: &Cx<State>,
    key: &'static str,
    label: &str,
    edit: &TextEdit,
    at: impl for<'a> Fn(&'a mut State) -> &'a mut TextEdit + 'static,
) -> Field {
    let t = theme::of(cx);
    Field {
        t,
        key,
        label: label.into(),
        input: text_input(edit, theme::md())
            .key(key)
            .label(label)
            .color(t.text)
            .caret(t.text, t.link.alpha(0.28))
            .on_edit(at),
        describe: None,
        error: None,
        disabled: false,
        rows: None,
    }
}

impl Field {
    /// For addresses, codes and keys.
    pub fn mono(mut self) -> Self {
        self.input = self.input.font(theme::xs().mono().lh(20.0));
        self
    }

    /// Takes several lines: as high as what is in it, between these many, and scrolls beyond them.
    pub fn rows(mut self, least: u8, most: u8) -> Self {
        self.rows = Some((f32::from(least), f32::from(most)));
        self
    }

    pub fn placeholder(mut self, words: &str) -> Self {
        self.input = self.input.placeholder(words, self.t.quiet);
        self
    }

    /// A line under it; an error takes its place.
    pub fn describe(mut self, line: impl Into<String>) -> Self {
        self.describe = Some(line.into());
        self
    }

    pub fn error(mut self, line: Option<impl Into<String>>) -> Self {
        self.error = line.map(Into::into);
        self
    }

    pub fn disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }

    /// Takes the caret when it first shows: on a page as in a dialog, where Rune's own asks for it.
    pub fn autofocus(mut self) -> Self {
        let key = self.key;
        self.input = self
            .input
            .autofocus()
            .on_mount(move |_: &mut State, tx: &mut Tx| tx.focus(key, true));
        self
    }

    /// Runs after each edit, on the text as it now is.
    pub fn on_change(mut self, f: impl Fn(&mut State, &mut Tx) + 'static) -> Self {
        self.input = self.input.on_input_change(f);
        self
    }

    /// Return was pressed.
    pub fn on_submit(mut self, f: impl Fn(&mut State, &mut Tx) + 'static) -> Self {
        self.input = self.input.on_submit(f);
        self
    }

    pub fn build(self) -> El {
        let t = self.t;
        let wrong = self.error.is_some();
        let (border, focus) = if wrong {
            (t.danger, t.danger)
        } else {
            (t.field_border, t.field_border_focus)
        };
        let input = match self.rows {
            Some((least, most)) => self
                .input
                .min_h(16.0 + 20.0 * least)
                .max_h(16.0 + 20.0 * most),
            None => self.input.single_line().h(36.0),
        };
        let mut input = input
            .w_full()
            .px(12.0)
            // A line of 20 in the middle of the 36.
            .py(8.0)
            .radius(10.0)
            .fill(t.field_bg)
            .border(1.0, border)
            .hover_border(if wrong {
                t.danger
            } else {
                t.field_border_hover
            })
            .focus_border(focus)
            .focus_ring(3.0, 0.0, focus.alpha(if t.dark { 0.3 } else { 0.22 }))
            .focus_ring_always()
            .invalid(wrong)
            .disabled(self.disabled);
        if self.disabled {
            input = input.opacity(0.5);
        }
        let line = self.error.or(self.describe).map(|line| {
            text(line)
                .key(format!("{}.line", self.key))
                .role(if wrong { "alert" } else { "text" })
                .font(theme::xs())
                .color(if wrong { t.danger } else { t.quiet })
                .wrap()
        });
        if line.is_some() {
            input = input.described_by(format!("{}.line", self.key));
        }
        col()
            .w_full()
            .gap(4.0)
            .child(
                text(self.label)
                    .font(theme::md().medium())
                    .color(t.text)
                    // The input carries the name; reading it twice helps nobody.
                    .a11y_hidden(),
            )
            .child(input)
            .children(line)
    }
}
