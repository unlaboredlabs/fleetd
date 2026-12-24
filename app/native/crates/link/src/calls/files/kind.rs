//! How a file shows inside fleetd, by its type and, for what the workspace takes as plain text, by its name; and the
//! names a file is kept under on this computer (app/desktop: files/kind.ts, src/shared/files.ts).

pub const DOCX: &str = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
pub const XLSX: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
pub const PPTX: &str = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Show {
    /// Its cells, split at this byte.
    Table(u8),
    Sheet,
    Markdown,
    Json,
    Pdf,
    /// Its language, as a Markdown fence names it.
    Code(&'static str),
    Text,
    Image,
    /// Word, PowerPoint, a zip: this computer's own app for it.
    App,
}

const CODE: &[(&[&str], &str)] = &[
    (&["ts", "mts", "cts"], "typescript"),
    (&["tsx"], "tsx"),
    (&["js", "mjs", "cjs"], "javascript"),
    (&["jsx"], "jsx"),
    (&["rs"], "rust"),
    (&["sh", "bash", "zsh"], "shellscript"),
    (&["toml"], "toml"),
    (&["yaml", "yml"], "yaml"),
    (&["py"], "python"),
    (&["go"], "go"),
    (&["css"], "css"),
    (&["html", "htm"], "html"),
    (&["sql"], "sql"),
    (&["diff", "patch"], "diff"),
];

/// A name's ending, in lower case; empty without one.
pub fn extension(name: &str) -> String {
    let ext = name.rsplit_once('.').map_or("", |(_, e)| e);
    ext.to_ascii_lowercase()
}

impl Show {
    pub fn of(name: &str, mime: &str) -> Show {
        let ext = extension(name);
        match mime {
            "text/csv" => return Show::Table(b','),
            _ if ext == "csv" => return Show::Table(b','),
            XLSX => return Show::Sheet,
            "application/pdf" => return Show::Pdf,
            m if m.starts_with("image/") => return Show::Image,
            "text/plain" => {}
            _ => return Show::App,
        }
        match &*ext {
            "tsv" => Show::Table(b'\t'),
            "md" | "markdown" => Show::Markdown,
            "json" | "geojson" => Show::Json,
            ext => CODE
                .iter()
                .find(|(all, _)| all.contains(&ext))
                .map_or(Show::Text, |(_, lang)| Show::Code(lang)),
        }
    }
}

/// A name to keep a file under here: no folders in it, and an ending of its type, so that opening it never runs it
/// (`run.command`, a text, is kept as `run.command.txt`).
pub fn safe_name(name: &str, mime: &str) -> String {
    let clean = |c: char| {
        if matches!(c, '/' | '\\' | ':') || c.is_control() {
            '_'
        } else {
            c
        }
    };
    let cleaned: String = name.chars().map(clean).collect();
    let base = cleaned.trim_start_matches('.').trim();
    let base = if base.is_empty() { "file" } else { base };
    // A zero byte is no text: only the name can say so then.
    let says = crate::files::mime(base, &[0]);
    if says == Some(mime) || (mime == "image/*" && says.is_some_and(|m| m.starts_with("image/"))) {
        return base.into();
    }
    let usual = match mime {
        "text/plain" => "txt",
        "text/csv" => "csv",
        "application/pdf" => "pdf",
        "application/zip" => "zip",
        "image/png" | "image/*" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        DOCX => "docx",
        XLSX => "xlsx",
        PPTX => "pptx",
        _ => "bin",
    };
    format!("{base}.{usual}")
}

/// The name a file is opened under: code a computer would run opens as text (`tool.py.txt`).
pub fn opened_name(name: &str, mime: &str) -> String {
    let safe = safe_name(name, mime);
    if matches!(&*extension(&safe), "py" | "js") {
        format!("{safe}.txt")
    } else {
        safe
    }
}

/// The `n`th name to try when `name` is taken, as a browser numbers them: `pebble (1).png`.
pub fn numbered(name: &str, n: usize) -> String {
    match name.rsplit_once('.') {
        _ if n == 0 => name.into(),
        Some((base, ext)) if !base.is_empty() => format!("{base} ({n}).{ext}"),
        _ => format!("{name} ({n})"),
    }
}
