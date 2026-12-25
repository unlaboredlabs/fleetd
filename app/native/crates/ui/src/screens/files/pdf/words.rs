//! A page's words, each character with its place in widths of the page: what a pointer is at, what is picked.

use std::ops::Range;

/// Left, top, right, bottom.
type Edges = [f32; 4];

#[derive(Default)]
pub(super) struct Words(pub Vec<(char, Edges)>);

fn outside(at: f32, from: f32, to: f32) -> f32 {
    (from - at).max(at - to).max(0.0)
}

impl Words {
    /// The place between two characters nearest to this point: in its line first, then along it.
    pub fn near(&self, x: f32, y: f32) -> usize {
        let mut best = (f32::MAX, 0);
        for (i, (_, [l, t, r, b])) in self.0.iter().enumerate().filter(|(_, (_, e))| e[2] > e[0]) {
            let far = outside(y, *t, *b) * 1000.0 + outside(x, *l, *r);
            if far < best.0 {
                best = (far, i + usize::from(x > (l + r) / 2.0));
            }
        }
        best.1
    }

    /// The word around a place, or its line.
    pub fn around(&self, at: usize, line: bool) -> Range<usize> {
        let ends = |c: char| if line { c == '\n' } else { c.is_whitespace() };
        let at = at.min(self.0.len());
        let from = self.0[..at].iter().rposition(|(c, _)| ends(*c)).map_or(0, |i| i + 1);
        let to = self.0[at..].iter().position(|(c, _)| ends(*c)).map_or(self.0.len(), |i| at + i);
        from..to
    }

    fn part(&self, range: Range<usize>) -> &[(char, Edges)] {
        let to = range.end.min(self.0.len());
        &self.0[range.start.min(to)..to]
    }

    pub fn text(&self, range: Range<usize>) -> String {
        self.part(range).iter().map(|(c, _)| *c).collect()
    }

    /// One shape for each stretch of a line that is picked.
    pub fn shapes(&self, range: Range<usize>) -> Vec<Edges> {
        let mut out: Vec<Edges> = Vec::new();
        for (c, [l, t, r, b]) in self.part(range) {
            if r <= l {
                continue;
            }
            let high = b - t;
            if let Some([_, top, right, bottom]) = out.last_mut()
                && outside((t + b) / 2.0, *top, *bottom) == 0.0
                && *l > *right - high
                && *l < *right + 2.0 * high
            {
                (*top, *right, *bottom) = (top.min(*t), right.max(*r), bottom.max(*b));
            } else if !c.is_whitespace() {
                out.push([*l, *t, *r, *b]);
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Letters 0.01 wide on lines 0.02 apart.
    fn words() -> Words {
        let mut all = Vec::new();
        for (line, says) in ["Paid by card", "in Oslo"].into_iter().enumerate() {
            let top = line as f32 * 0.02;
            for (i, c) in says.chars().enumerate() {
                let left = i as f32 * 0.01;
                all.push((c, [left, top, left + 0.01, top + 0.015]));
            }
            all.push(('\n', [0.0; 4]));
        }
        Words(all)
    }

    #[test]
    fn a_point_is_at_the_nearest_place_of_its_line() {
        let w = words();
        assert_eq!(w.near(0.051, 0.007), 5);
        assert_eq!(w.near(0.058, 0.007), 6);
        assert_eq!(w.near(0.9, 0.007), 12);
        assert_eq!(w.near(0.9, 0.9), 20);
        assert_eq!(Words::default().near(0.5, 0.5), 0);
    }

    #[test]
    fn a_word_and_a_line_are_picked_whole() {
        let w = words();
        assert_eq!(w.text(w.around(6, false)), "by");
        assert_eq!(w.text(w.around(6, true)), "Paid by card");
        assert_eq!(w.text(w.around(0, false)), "Paid");
        assert_eq!(w.text(w.around(99, false)), "");
        assert_eq!(w.text(5..usize::MAX), "by card\nin Oslo\n");
    }

    #[test]
    fn each_line_is_one_shape() {
        let shapes = words().shapes(5..15);
        assert_eq!(shapes.len(), 2, "{shapes:?}");
        assert!((shapes[0][0] - 0.05).abs() < 1e-6 && (shapes[0][2] - 0.12).abs() < 1e-6);
        assert!(shapes[1][0] < 1e-6 && (shapes[1][2] - 0.02).abs() < 1e-6);
    }
}
