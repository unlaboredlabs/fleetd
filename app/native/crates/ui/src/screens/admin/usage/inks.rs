//! The colours of Usage's marks, as today's app has them (tokens.css, `--model-*` and `--work-*`), light and dark.

use rune::Color;

use super::model::OTHER;
use crate::theme::Theme;

/// By `Series::ink`: Claude's three, OpenAI's, Google's, xAI's, everyone else's.
const MODELS: [[u32; 2]; OTHER as usize] = [
    [0xea6a_3aff, 0xe874_46ff],
    [0xad42_17ff, 0xb046_1eff],
    [0xdd9a_14ff, 0xc98f_20ff],
    [0x1fb5_7dff, 0x2bb5_83ff],
    [0x007a_4cff, 0x0080_4fff],
    [0x8fae_2bff, 0x8ca8_36ff],
    [0x4f93_eaff, 0x5b9c_f0ff],
    [0x1b55_b8ff, 0x2a62_c0ff],
    [0x9873_e0ff, 0x9a7c_e6ff],
    [0xd254_7fff, 0xd551_81ff],
    [0x7c82_8cff, 0x8b91_9bff],
];
const REST: [u32; 2] = [0xc3c8_cfff, 0x4a4e_57ff];
const ORDERS: [u32; 2] = [0xa9b8_c9ff, 0x5568_7eff];
const MERGES: [u32; 2] = [0x4a65_82ff, 0xa3ba_d3ff];

fn of(t: &Theme, ink: [u32; 2]) -> Color {
    Color::srgba(ink[usize::from(t.dark)])
}

pub fn model(t: &Theme, ink: u8) -> Color {
    of(t, MODELS.get(usize::from(ink)).copied().unwrap_or(REST))
}

pub fn orders(t: &Theme) -> Color {
    of(t, ORDERS)
}

pub fn merges(t: &Theme) -> Color {
    of(t, MERGES)
}
