//! A QR code of a short text: bytes, the lowest correction (a scanner reads it off a screen, not off a crumpled
//! label), the smallest version that holds it. ISO/IEC 18004.

use rune::Pixels;

/// Clear modules a scanner needs around it.
const QUIET: usize = 4;

/// Correction bytes of a block, and the blocks, of versions 1 to 40 at level L.
const CHECK: [u8; 40] = [
    7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30,
    30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
];
const BLOCKS: [u8; 40] = [
    1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19,
    19, 20, 21, 22, 24, 25,
];

/// Its picture, black on white with the clear edge, one pixel a module: drawn larger with sharp edges.
pub fn picture(text: &str) -> Option<Pixels> {
    let code = Code::of(text.as_bytes())?;
    let side = code.size + 2 * QUIET;
    let mut out = vec![255; side * side * 4];
    for y in 0..code.size {
        for x in (0..code.size).filter(|x| code.dark(*x, y)) {
            let at = ((y + QUIET) * side + x + QUIET) * 4;
            out[at..at + 3].fill(0);
        }
    }
    Some(Pixels::from_rgba(side as u32, side as u32, out))
}

/// What a module is: dark or light, and of the pattern, not the text.
const DARK: u8 = 1;
const FIXED: u8 = 2;

#[derive(Clone)]
struct Code {
    size: usize,
    modules: Vec<u8>,
}

/// Bits of data and correction a version has room for.
fn room(version: usize) -> usize {
    let mut bits = (16 * version + 128) * version + 64;
    if version >= 2 {
        let marks = version / 7 + 2;
        bits -= (25 * marks - 10) * marks - 55;
        if version >= 7 {
            bits -= 36;
        }
    }
    bits
}

/// The bytes of the text a version holds, its two or three of heading included.
fn holds(version: usize) -> usize {
    room(version) / 8 - usize::from(CHECK[version - 1]) * usize::from(BLOCKS[version - 1])
}

impl Code {
    fn of(text: &[u8]) -> Option<Code> {
        let head = |version: usize| if version < 10 { 2 } else { 3 };
        let version = (1..=40).find(|v| text.len() + head(*v) <= holds(*v))?;
        // Four bits say it is bytes, the next eight or sixteen how many; the text follows half a byte off.
        let mut nibbles = vec![4];
        let count = text.len();
        let at = if version < 10 { [4, 0].iter() } else { [12, 8, 4, 0].iter() };
        nibbles.extend(at.map(|shift| (count >> shift & 15) as u8));
        nibbles.extend(text.iter().flat_map(|b| [b >> 4, b & 15]));
        nibbles.push(0);
        let mut data: Vec<u8> = nibbles.chunks(2).map(|n| n[0] << 4 | n[1]).collect();
        let pad = [0xec, 0x11].into_iter().cycle().take(holds(version) - data.len());
        data.extend(pad);

        let size = version * 4 + 17;
        let mut code = Code {
            size,
            modules: vec![0; size * size],
        };
        code.pattern(version);
        code.write(&woven(version, &data));
        let masked = (0..8).map(|mask| {
            let mut one = code.clone();
            one.mask(mask);
            one.name(mask);
            one
        });
        masked.min_by_key(Code::penalty)
    }

    fn dark(&self, x: usize, y: usize) -> bool {
        self.modules[y * self.size + x] & DARK != 0
    }

    fn fix(&mut self, x: usize, y: usize, dark: bool) {
        self.modules[y * self.size + x] = FIXED | u8::from(dark);
    }

    /// What stands in every code of this version: the corners, the marks between them, the timing, the version.
    fn pattern(&mut self, version: usize) {
        let size = self.size;
        for i in 0..size {
            self.fix(6, i, i % 2 == 0);
            self.fix(i, 6, i % 2 == 0);
        }
        for (cx, cy) in [(3, 3), (size - 4, 3), (3, size - 4)] {
            for y in cy.max(4) - 4..=(cy + 4).min(size - 1) {
                for x in cx.max(4) - 4..=(cx + 4).min(size - 1) {
                    let far = x.abs_diff(cx).max(y.abs_diff(cy));
                    self.fix(x, y, far != 2 && far != 4);
                }
            }
        }
        // `max(4) - 4` begins the near corners at 0, as they do.
        let marks = marks(version);
        let last = marks.len().saturating_sub(1);
        for (i, cy) in marks.iter().enumerate() {
            for (j, cx) in marks.iter().enumerate() {
                if [(0, 0), (0, last), (last, 0)].contains(&(i, j)) {
                    continue;
                }
                for y in cy - 2..=cy + 2 {
                    for x in cx - 2..=cx + 2 {
                        self.fix(x, y, x.abs_diff(*cx).max(y.abs_diff(*cy)) != 1);
                    }
                }
            }
        }
        // Held for the mask's name, so the text goes around it.
        self.name(0);
        if version >= 7 {
            let mut rest = version;
            for _ in 0..12 {
                rest = (rest << 1) ^ ((rest >> 11) * 0x1f25);
            }
            let bits = version << 12 | rest;
            for i in 0..18 {
                let (far, near) = (size - 11 + i % 3, i / 3);
                self.fix(far, near, bits >> i & 1 != 0);
                self.fix(near, far, bits >> i & 1 != 0);
            }
        }
    }

    /// The level and the mask, twice.
    fn name(&mut self, mask: usize) {
        let data = 1 << 3 | mask;
        let mut rest = data;
        for _ in 0..10 {
            rest = (rest << 1) ^ ((rest >> 9) * 0x537);
        }
        let bits = (data << 10 | rest) ^ 0x5412;
        let bit = |i: usize| bits >> i & 1 != 0;
        let size = self.size;
        for i in 0..6 {
            self.fix(8, i, bit(i));
            self.fix(5 - i, 8, bit(i + 9));
        }
        self.fix(8, 7, bit(6));
        self.fix(8, 8, bit(7));
        self.fix(7, 8, bit(8));
        for i in 0..8 {
            self.fix(size - 1 - i, 8, bit(i));
        }
        for i in 8..15 {
            self.fix(8, size - 15 + i, bit(i));
        }
        self.fix(8, size - 8, true);
    }

    /// Up and down in columns two wide, from the right, around the pattern.
    fn write(&mut self, bytes: &[u8]) {
        let size = self.size;
        let mut at = 0;
        let columns = (0..size / 2).map(|n| {
            let right = size - 1 - 2 * n;
            if right <= 6 { right - 1 } else { right }
        });
        for (n, right) in columns.enumerate() {
            for step in 0..size {
                let y = if n % 2 == 0 { size - 1 - step } else { step };
                for x in [right, right - 1] {
                    if self.modules[y * size + x] & FIXED == 0 && at < bytes.len() * 8 {
                        self.modules[y * size + x] = bytes[at / 8] >> (7 - at % 8) & 1;
                        at += 1;
                    }
                }
            }
        }
    }

    fn mask(&mut self, mask: usize) {
        for y in 0..self.size {
            for x in 0..self.size {
                let turns = match mask {
                    0 => (x + y) % 2 == 0,
                    1 => y % 2 == 0,
                    2 => x % 3 == 0,
                    3 => (x + y) % 3 == 0,
                    4 => (x / 3 + y / 2) % 2 == 0,
                    5 => x * y % 2 + x * y % 3 == 0,
                    6 => (x * y % 2 + x * y % 3) % 2 == 0,
                    _ => ((x + y) % 2 + x * y % 3) % 2 == 0,
                };
                let module = &mut self.modules[y * self.size + x];
                if turns && *module & FIXED == 0 {
                    *module ^= DARK;
                }
            }
        }
    }

    /// How hard it is to read: long runs, blocks, what looks like a corner, and too much of one colour.
    fn penalty(&self) -> usize {
        let size = self.size;
        let mut out = 0;
        for line in 0..2 * size {
            let dark = |i: usize| {
                let (x, y) = if line < size { (i, line) } else { (line - size, i) };
                self.dark(x, y)
            };
            // Lengths by turns light and dark, the clear edge with the first and the last.
            let mut runs = vec![0];
            for i in 0..size {
                if dark(i) != runs.len().is_multiple_of(2) {
                    runs.push(0);
                }
                *runs.last_mut().unwrap() += 1;
            }
            out += runs.iter().filter(|n| **n >= 5).map(|n| n - 2).sum::<usize>();
            if runs.len().is_multiple_of(2) {
                runs.push(0);
            }
            runs[0] += size;
            *runs.last_mut().unwrap() += size;
            // Dark, light, dark, light, dark as 1:1:3:1:1 is a corner's, with four clear on a side.
            for w in runs.windows(7).step_by(2) {
                let n = w[1];
                if w[2] == n && w[3] == 3 * n && w[4] == n && w[5] == n {
                    let sides = [(w[0], w[6]), (w[6], w[0])];
                    out += 40 * sides.iter().filter(|(a, b)| *a >= 4 * n && *b >= n).count();
                }
            }
        }
        for y in 1..size {
            for x in 1..size {
                let is = self.dark(x, y);
                let same = is == self.dark(x - 1, y)
                    && is == self.dark(x, y - 1)
                    && is == self.dark(x - 1, y - 1);
                out += 3 * usize::from(same);
            }
        }
        let all = size * size;
        let dark = self.modules.iter().filter(|m| **m & DARK != 0).count();
        // Ten for each whole twentieth away from half and half.
        out + (dark * 20).abs_diff(all * 10).div_ceil(all).saturating_sub(1) * 10
    }
}

/// Where the smaller marks stand, on both axes.
fn marks(version: usize) -> Vec<usize> {
    if version == 1 {
        return Vec::new();
    }
    let count = version / 7 + 2;
    let step = (version * 8 + count * 3 + 5) / (count * 4 - 4) * 2;
    let size = version * 4 + 17;
    let far = (0..count - 1).rev().map(|i| size - 7 - i * step);
    std::iter::once(6).chain(far).collect()
}

/// The data in its blocks, each with its correction, a byte of each in turn.
fn woven(version: usize, data: &[u8]) -> Vec<u8> {
    let blocks = usize::from(BLOCKS[version - 1]);
    let check = usize::from(CHECK[version - 1]);
    let all = room(version) / 8;
    let short = blocks - all % blocks;
    let small = all / blocks - check;
    let mut rest = data;
    let parts: Vec<(&[u8], Vec<u8>)> = (0..blocks)
        .map(|i| {
            let (part, more) = rest.split_at(small + usize::from(i >= short));
            rest = more;
            (part, correction(part, check))
        })
        .collect();
    let mut out = Vec::with_capacity(all);
    for i in 0..=small {
        out.extend(parts.iter().filter_map(|(part, _)| part.get(i)));
    }
    for i in 0..check {
        out.extend(parts.iter().map(|(_, check)| check[i]));
    }
    out
}

/// Of GF(2^8) by 0x11d.
fn times(a: u8, b: u8) -> u8 {
    (0..8).rev().fold(0, |z: u8, i| {
        let z = (z << 1) ^ ((z >> 7) * 0x1d);
        z ^ ((b >> i & 1) * a)
    })
}

/// What Reed and Solomon leave of a block divided by the polynomial of that many bytes.
fn correction(block: &[u8], len: usize) -> Vec<u8> {
    let mut by = vec![0; len];
    by[len - 1] = 1;
    let mut root = 1;
    for _ in 0..len {
        for j in 0..len {
            by[j] = times(by[j], root) ^ by.get(j + 1).copied().unwrap_or(0);
        }
        root = times(root, 2);
    }
    let mut out = vec![0; len];
    for byte in block {
        let lead = byte ^ out[0];
        out.rotate_left(1);
        out[len - 1] = 0;
        for (o, b) in out.iter_mut().zip(&by) {
            *o ^= times(*b, lead);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Against what today's app draws of the same texts, module for module.
    #[test]
    fn it_is_the_code_todays_app_draws() {
        let print = |text: &str| {
            let code = Code::of(text.as_bytes()).unwrap();
            let all = code.modules.iter().map(|m| u64::from(m & DARK));
            let sum = all.fold(0xcbf2_9ce4_8422_2325, |h: u64, m| (h ^ m).wrapping_mul(0x100_0000_01b3));
            (code.size, sum)
        };
        let link = "fleetd://pair?hub=https%3A%2F%2Fdevbox.example&code=K7QX-2M4P";
        assert_eq!(print(link), (33, 0x4baa_6e97_5548_30a3));
        assert_eq!(print("a"), (21, 0xeb68_7a4f_457a_b9ef));
        assert_eq!(print(&"xyz ".repeat(200)), (97, 0x26bc_7b04_4654_adcb));
        assert_eq!(print(&"é/".repeat(70)), (53, 0x3248_6370_4176_25f0));
        assert!(Code::of(&[0; 3000]).is_none());
    }
}
