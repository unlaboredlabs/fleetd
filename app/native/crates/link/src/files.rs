//! What the hub takes a file as (app/desktop: src/shared/files.ts). The hub checks the bytes again and refuses a file
//! whose bytes say otherwise.

/// What the hub takes, in words, for a refusal.
pub const TAKES: &str = "images, PDFs, text and CSV, Word, Excel and PowerPoint files, and zips";

/// Names that say text, as the hub's: notes, data, invites, mail, code.
const TEXT: &[&str] = &[
    "txt", "md", "markdown", "log", "json", "yaml", "yml", "toml", "xml", "ics", "vcf", "eml",
    "tsv", "srt", "vtt", "py", "js", "ts", "rs", "go", "sql",
];

const HEAD: usize = 64 * 1024;

/// A file's type for `Upload.mime`: what its name says, or text for any other name whose bytes are text. `None` for a
/// file the hub doesn't take.
pub fn mime(name: &str, bytes: &[u8]) -> Option<&'static str> {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase());
    Some(match ext.as_deref().unwrap_or_default() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "pdf" => "application/pdf",
        "csv" => "text/csv",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "zip" => "application/zip",
        ext if TEXT.contains(&ext) || looks_text(bytes) => "text/plain",
        _ => return None,
    })
}

/// The hub's own test for text: UTF-16's mark, or no zero byte near the start.
fn looks_text(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(HEAD)];
    head.starts_with(&[0xfe, 0xff]) || head.starts_with(&[0xff, 0xfe]) || !head.contains(&0)
}

#[cfg(test)]
mod tests {
    use super::mime;

    #[test]
    fn a_files_type_is_its_names_or_text_when_it_is_text() {
        assert_eq!(mime("Photo.JPG", b"\xff\xd8"), Some("image/jpeg"));
        assert_eq!(mime("notes.md", b"\xff"), Some("text/plain"));
        assert_eq!(mime("Makefile", b"all:\n"), Some("text/plain"));
        assert_eq!(mime("core.bin", b"\x7fELF\0"), None);
    }
}
