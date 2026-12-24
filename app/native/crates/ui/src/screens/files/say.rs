//! What a file and an artifact are called: their kind, their size, when they came.

use link::calls::files::{Version, kind};
use rune::{Color, Icon, LocalTime};

use crate::icons;
use crate::theme::Theme;
use crate::words;

/// "today 14:02", "yesterday 9:14 AM", "Thu 14:02" within a week, then "12 Oct": always with its day, as a bare time
/// can't say which one.
pub fn when(at: i64, now: i64, h24: bool) -> String {
    let clock = || words::clock(at, h24);
    match words::day(now) - words::day(at) {
        i64::MIN..=0 => format!("today {}", clock()),
        1 => format!("yesterday {}", clock()),
        2..=5 => format!("{} {}", words::short(at, now, h24), clock()),
        _ if LocalTime::at(at).year == LocalTime::at(now).year => words::short(at, now, h24),
        _ => {
            let day = words::short(at, now, h24);
            let year = LocalTime::at(at).year;
            // Its own two last digits read as a day.
            let short = format!(" {:02}", year.rem_euclid(100));
            format!("{} {year}", day.strip_suffix(&short).unwrap_or(&day))
        }
    }
}

/// "812 B", "14 KB", "4.1 MB".
pub fn size(bytes: u64) -> String {
    match bytes {
        0..1024 => format!("{bytes} B"),
        1024..1_048_576 => format!("{} KB", bytes / 1024),
        _ => format!("{:.1} MB", bytes as f64 / 1_048_576.0),
    }
}

/// "4.1 of 20.3 MB": how far a file on its way is.
pub fn part(done: u64, total: u64) -> String {
    let done = done.min(total);
    if total >= 1_048_576 {
        let mb = |n: u64| n as f64 / 1_048_576.0;
        return format!("{:.1} of {:.1} MB", mb(done), mb(total));
    }
    format!("{} of {}", done / 1024, size(total))
}

pub fn count(n: usize) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// A file's kind, by its name where that says more than its type.
pub fn kind(name: &str, mime: &str) -> &'static str {
    if matches!(mime, "text/plain" | "text/csv") {
        let known = match &*kind::extension(name) {
            "csv" => "CSV",
            "tsv" => "TSV",
            "md" | "markdown" => "Markdown",
            "json" | "geojson" => "JSON",
            "ts" | "tsx" | "mts" | "cts" => "TypeScript",
            "js" | "jsx" | "mjs" | "cjs" => "JavaScript",
            "rs" => "Rust",
            "sh" | "bash" | "zsh" => "Shell script",
            "toml" => "TOML",
            "yaml" | "yml" => "YAML",
            "py" => "Python",
            "go" => "Go",
            "css" => "CSS",
            "html" | "htm" => "HTML",
            "sql" => "SQL",
            "diff" | "patch" => "Diff",
            _ => "",
        };
        if !known.is_empty() {
            return known;
        }
    }
    match mime {
        "application/pdf" => "PDF",
        kind::DOCX => "Word document",
        kind::XLSX => "Excel spreadsheet",
        kind::PPTX => "PowerPoint",
        "application/zip" => "Zip archive",
        "text/csv" => "CSV",
        "text/plain" => "Text",
        m if m.starts_with("image/") => "Image",
        _ => "File",
    }
}

/// The kind within a sentence: "Word document", "zip archive".
pub fn noun(name: &str, mime: &str) -> String {
    let kind = kind(name, mime);
    if matches!(kind, "Zip archive" | "File" | "Text" | "Image") {
        kind.to_lowercase()
    } else {
        kind.into()
    }
}

/// The colour of a kind's tile.
pub fn tint(t: &Theme, mime: &str) -> Color {
    match mime {
        "application/pdf" => t.danger,
        kind::DOCX => t.accent,
        "text/csv" | kind::XLSX => t.success,
        kind::PPTX => t.series_2,
        _ => t.quiet,
    }
}

pub fn glyph(mime: &str) -> &'static Icon {
    match mime {
        "application/pdf" | "text/plain" | kind::DOCX => &icons::FILE_TEXT,
        "text/csv" | kind::XLSX => &icons::FILE_SPREADSHEET,
        kind::PPTX => &icons::PRESENTATION,
        "application/zip" => &icons::FILE_ARCHIVE,
        m if m.starts_with("image/") => &icons::FILE_IMAGE,
        _ => &icons::FILE,
    }
}

pub fn format(of: &str) -> String {
    match of {
        "md" => "Markdown".into(),
        "html" => "HTML".into(),
        other => other.to_uppercase(),
    }
}

pub fn format_glyph(of: &str) -> &'static Icon {
    if of == "html" {
        &icons::FILE_CODE_2
    } else {
        &icons::FILE_TEXT
    }
}

/// An artifact's row says this as the pointer rests on it.
pub fn detail(v: &Version) -> String {
    let kind = format(&v.format);
    match v.version {
        0..=1 => format!("{kind} · {}", v.by),
        n => format!("{kind} · {} · version {n}", v.by),
    }
}

/// The line under an artifact's title while it has one version.
pub fn line(v: &Version, now: i64, h24: bool) -> String {
    let base = format!("{} · {} · {}", format(&v.format), v.by, when(v.at.0, now, h24));
    if v.version > 1 {
        format!("{base} · version {}", v.version)
    } else {
        base
    }
}

/// One version among the others: "Version 2 (newest) · Lead · today 14:02".
pub fn version(v: &Version, newest: u64, now: i64, h24: bool) -> String {
    let mark = if v.version == newest { " (newest)" } else { "" };
    format!("Version {}{mark} · {} · {}", v.version, v.by, when(v.at.0, now, h24))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_are_todays() {
        assert_eq!(size(812), "812 B");
        assert_eq!(size(14_900), "14 KB");
        assert_eq!(size(4_300_000), "4.1 MB");
        assert_eq!(part(4_300_000, 21_300_000), "4.1 of 20.3 MB");
        assert_eq!(part(2048, 14_900), "2 of 14 KB");
        assert_eq!(count(1_234_567), "1,234,567");
        assert_eq!(count(999), "999");
    }

    #[test]
    fn a_time_has_its_day() {
        // Noon or so on 19 October 2026, wherever this runs.
        let now = words::midnight(1_792_400_587_195) - 43_200_000;
        let day = 86_400_000;
        assert_eq!(when(now, now, true), "today 12:00");
        assert_eq!(when(now - day, now, true), "yesterday 12:00");
        assert_eq!(when(now - 3 * day, now, true), "Fri 12:00");
        assert_eq!(when(now - 7 * day, now, true), "12 Oct");
        assert_eq!(when(now - 366 * day, now, true), "18 Oct 2025");
    }
}
