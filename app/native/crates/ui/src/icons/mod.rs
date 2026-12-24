//! Lucide's icons, as today's app wears them. An icon takes a colour as text does, its hover's and its group's too.

use rune::{Color, El, Icon};

macro_rules! lucide {
    ($($name:ident $title:literal $body:literal;)*) => {
        $(pub static $name: Icon = Icon {
            name: $title,
            view: 24.0,
            body: concat!(
                r#"<g fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">"#,
                $body,
                "</g>",
            ),
        };)*
    };
}
include!("lucide.rs");

pub fn icon(icon: &'static Icon, size: f32, color: Color) -> El {
    rune::icon(icon, size).color(color)
}
