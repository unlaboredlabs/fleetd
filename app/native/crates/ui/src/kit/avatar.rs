use rune::{Color, El, el, row, text};

use crate::theme::{Theme, radius};

/// A person's circle: their initials in their own tint, the same on every device.
pub fn person(t: &Theme, name: &str, size: f32) -> El {
    let dot = row().size(size, size).center().radius(radius::PILL);
    if name.is_empty() {
        // Not known yet: its place, still.
        return dot.fill(t.row_on);
    }
    let mut letters = initials(name);
    if size < 24.0 {
        letters.truncate(letters.chars().next().map_or(0, char::len_utf8));
    }
    let one = letters.chars().count() == 1;
    let tint = tint(t.dark, name);
    dot.fill(tint.alpha(if t.dark { 0.28 } else { 0.16 }))
        .child(
            text(letters)
                .font(rune::TextStyle::new(
                    (size * if one { 0.46 } else { 0.38 }).round(),
                    600.0,
                ))
                .color(tint)
                .a11y_hidden(),
        )
}

/// A workspace's mark: its first letter on its colour, a small square where a bot's is round.
pub fn workspace(t: &Theme, name: &str, size: f32) -> El {
    let letter = name.trim().chars().next().map_or('·', upper);
    row()
        .size(size, size)
        .center()
        .radius(radius::XS)
        .fill(t.text)
        .child(
            text(letter.to_string())
                .font(rune::TextStyle::new(size / 2.0, 600.0))
                .color(t.bg)
                .a11y_hidden(),
        )
}

/// A dot that says something is new, or waits.
pub fn dot(color: Color, size: f32) -> El {
    el().size(size, size).radius(radius::PILL).fill(color)
}

fn upper(c: char) -> char {
    c.to_uppercase().next().unwrap_or(c)
}

/// "Ada" is A, "billing-api" BA, "docs site" DS; a name without a letter keeps its first character.
fn initials(name: &str) -> String {
    let words = name.split(|c: char| !c.is_alphanumeric());
    let first = words.filter_map(|w| w.chars().next()).take(2).map(upper);
    let said: String = first.collect();
    if said.is_empty() {
        name.trim().chars().next().unwrap_or('?').to_string()
    } else {
        said
    }
}

fn tint(dark: bool, name: &str) -> Color {
    const TINTS: [(u32, u32); 10] = [
        (0x007a_ffff, 0x0a84_ffff),
        (0x34c7_59ff, 0x30d1_58ff),
        (0xff95_00ff, 0xff9f_0aff),
        (0xaf52_deff, 0xbf5a_f2ff),
        (0xff2d_55ff, 0xff37_5fff),
        (0x30b0_c7ff, 0x40c8_e0ff),
        (0x5856_d6ff, 0x5e5c_e6ff),
        (0xa284_5eff, 0xac8e_68ff),
        (0x00c7_beff, 0x66d4_cfff),
        (0xff3b_30ff, 0xff45_3aff),
    ];
    let hash = name.encode_utf16().fold(0x811c_9dc5_u32, |h, unit| {
        (h ^ u32::from(unit)).wrapping_mul(0x0100_0193)
    });
    let (light, night) = TINTS[hash as usize % TINTS.len()];
    Color::srgba(if dark { night } else { light })
}

#[cfg(test)]
mod tests {
    #[test]
    fn initials_are_todays() {
        let said =
            ["Ada", "billing-api", "docs site", "  ", "山田 太郎", "éa"].map(super::initials);
        assert_eq!(said, ["A", "BA", "DS", "?", "山太", "É"]);
    }
}
