//! A table's cells, kept as one text and where each cell and row ends in it: ten thousand rows cost their words and a
//! few bytes more, not an allocation for each cell. And CSV and TSV, as spreadsheets read them (RFC 4180).

/// The rows shown at most, and the columns of one row.
pub const MAX_ROWS: usize = 10_000;
pub const MAX_COLUMNS: usize = 500;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Table {
    text: String,
    /// Where each cell ends in `text`, one row after the other.
    cells: Vec<u32>,
    /// How many cells there are up to each row's end.
    rows: Vec<u32>,
    columns: usize,
    /// There are rows after these.
    pub more: bool,
}

impl Table {
    pub fn rows(&self) -> usize {
        self.rows.len()
    }

    pub fn columns(&self) -> usize {
        self.columns
    }

    fn span(&self, row: usize) -> std::ops::Range<usize> {
        let Some(end) = self.rows.get(row) else {
            return 0..0;
        };
        let start = row.checked_sub(1).map_or(0, |r| self.rows[r]);
        start as usize..*end as usize
    }

    /// Empty for a cell that isn't there.
    pub fn cell(&self, row: usize, column: usize) -> &str {
        let span = self.span(row);
        let at = span.start + column;
        if at >= span.end {
            return "";
        }
        let start = at.checked_sub(1).map_or(0, |c| self.cells[c]);
        &self.text[start as usize..self.cells[at] as usize]
    }

    /// A row's cells, up to its last one.
    pub fn row(&self, row: usize) -> impl ExactSizeIterator<Item = &str> {
        (0..self.span(row).len()).map(move |c| self.cell(row, c))
    }

    pub(super) fn end_cell(&mut self) {
        let row = self.rows.last().copied().unwrap_or(0) as usize;
        if self.cells.len() - row >= MAX_COLUMNS {
            // Its words go: they are nobody's.
            let end = self.cells.last().copied().unwrap_or(0) as usize;
            self.text.truncate(end);
            return;
        }
        self.cells.push(self.text.len() as u32);
    }

    pub(super) fn end_row(&mut self) {
        let row = self.rows.last().copied().unwrap_or(0) as usize;
        self.columns = self.columns.max(self.cells.len() - row);
        self.rows.push(self.cells.len() as u32);
    }

    pub(super) fn put(&mut self, text: &str) {
        self.text.push_str(text);
    }

    /// How many cells the row being written has.
    pub(super) fn open(&self) -> usize {
        self.cells.len() - self.rows.last().copied().unwrap_or(0) as usize
    }

    pub(super) fn long(&self, most: usize) -> bool {
        self.text.len() > most
    }

    /// Without the empty rows at its end.
    pub(super) fn shrink(&mut self) {
        while self.rows() > 0 && self.span(self.rows() - 1).is_empty() {
            self.rows.pop();
        }
        self.fit();
    }

    /// The first rows of `text`, `most` at most. `cut`: it is a file's start, so its last line may be half of one and
    /// is left out.
    pub fn delimited(text: &str, sep: u8, most: usize, cut: bool) -> Table {
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        let b = text.as_bytes();
        let mut t = Table::default();
        let (mut i, mut fresh) = (0, true);
        while i < b.len() {
            if t.rows() == most {
                t.more = true;
                t.fit();
                return t;
            }
            if fresh && b[i] == b'"' {
                fresh = false;
                i += 1;
                // To the quote that ends it; two of them are one.
                loop {
                    let end = memchr(&b[i..], b'"').map_or(b.len(), |n| i + n);
                    t.put(&text[i..end]);
                    i = end + 1;
                    if b.get(i) != Some(&b'"') {
                        break;
                    }
                    t.put("\"");
                    i += 1;
                }
                i = i.min(b.len());
                continue;
            }
            let stop = |c: &u8| *c == sep || *c == b'\n' || *c == b'\r';
            let end = b[i..].iter().position(stop).map_or(b.len(), |n| i + n);
            t.put(&text[i..end]);
            i = end;
            if i == b.len() {
                break;
            }
            t.end_cell();
            fresh = true;
            if b[i] != sep {
                t.end_row();
                i += usize::from(b[i] == b'\r' && b.get(i + 1) == Some(&b'\n'));
            }
            i += 1;
        }
        let end = t.cells.last().copied().unwrap_or(0) as usize;
        if cut {
            t.more = true;
            t.cells.truncate(t.rows.last().copied().unwrap_or(0) as usize);
            t.text.truncate(t.cells.last().copied().unwrap_or(0) as usize);
        } else if t.text.len() > end || t.open() > 0 {
            t.end_cell();
            t.end_row();
        }
        t.fit();
        t
    }

    fn fit(&mut self) {
        self.text.shrink_to_fit();
        self.cells.shrink_to_fit();
        self.rows.shrink_to_fit();
    }
}

fn memchr(b: &[u8], of: u8) -> Option<usize> {
    b.iter().position(|c| *c == of)
}
