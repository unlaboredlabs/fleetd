use std::io::{Read, Write};
use std::path::PathBuf;
use std::time::Instant;

use super::*;
use crate::b64;
use crate::calls::trial::Trial;

const BOT: &str = r#""projectRef":{"machineId":"m","projectId":"p"}"#;

fn bot() -> BotId {
    BotId {
        machine: "m".into(),
        project: "p".into(),
    }
}

fn version(n: u64) -> String {
    format!(
        r#"{{"version":{n},"title":"The harbour","format":"md","by":"Lead","at":"2026-12-20T09:00:00Z","bytes":7}}"#
    )
}

/// The piece the hub would send of `file` for `input`.
fn piece(input: &str, file: &[u8], name: &str, mime: &str) -> String {
    let input = Json::parse_str(input).unwrap();
    let of = |key| input.get(key).and_then(Json::u64).unwrap() as usize;
    let start = of("offset").min(file.len());
    let end = (start + of("length")).min(file.len());
    let data = b64::standard(&file[start..end]);
    format!(
        r#"{{"attachmentId":"F1","name":"{name}","mime":"{mime}","bytes":{},"offset":{start},"dataB64":"{data}"}}"#,
        file.len()
    )
}

fn look(name: &str, mime: &str) -> Ask {
    Ask::Look {
        bot: bot(),
        file: "F1".into(),
        name: name.into(),
        mime: mime.into(),
    }
}

/// Answers and runs until the file is shown; how many pieces that took.
fn show(t: &mut Trial<Area>, file: &[u8], name: &str, mime: &str) -> usize {
    let mut pieces = 0;
    while t.table.said.is_empty() {
        if let Some((_, input, _)) = t.table.calls.first() {
            let got = piece(input, file, name, mime);
            t.answer("attachment_get", &got);
            pieces += 1;
        } else {
            t.back();
        }
    }
    pieces
}

fn looked(t: &mut Trial<Area>) -> Looked {
    match t.table.said.remove(0) {
        Heard::Looked { got: Ok(l), .. } => l,
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_list_is_read_again_when_it_changes_and_after_the_link_was_gone() {
    let mut t = Trial::<Area>::default();
    let changed = format!(r#"{{"type":"artifacts.changed","data":{{{BOT}}}}}"#);
    t.event(&changed);
    assert!(t.table.calls.is_empty(), "nobody looks at it");
    t.ask(Ask::List(bot()));
    let one = format!(r#"{{"artifacts":[{{"name":"harbour","newest":{}}}],"files":[]}}"#, version(3));
    assert_eq!(t.answer("artifacts_list", &one), format!("{{{BOT}}}"));
    let Heard::Listed { all: Ok(all), .. } = t.table.said.remove(0) else {
        panic!()
    };
    assert_eq!((all.artifacts[0].newest.version, all.files.len()), (3, 0));

    t.event(r#"{"type":"chat.message","machineId":"m","projectId":"p","data":{"message":{"attachments":[]}}}"#);
    assert!(t.table.calls.is_empty());
    t.event(r#"{"type":"chat.message","machineId":"m","projectId":"p","data":{"message":{"attachments":[{}]}}}"#);
    t.event(&changed);
    t.refuse("artifacts_list", CallError::offline());
    assert_eq!(t.table.calls.len(), 1, "changed meanwhile: read once more");
    t.refuse("artifacts_list", CallError::offline());
    assert!(matches!(&t.table.said[1], Heard::Listed { all: Err(Trouble::Offline), .. }));
    t.connected(true);
    t.answer("artifacts_list", &one);
    t.connected(true);
    assert!(t.table.calls.is_empty(), "it stands");
    t.connected(false);
    assert_eq!(t.table.calls.len(), 1);
}

#[test]
fn the_artifact_asked_for_last_is_the_one_shown() {
    let mut t = Trial::<Area>::default();
    let ask = |name: &str, version| Ask::Artifact {
        bot: bot(),
        name: name.into(),
        version,
    };
    let got = |name: &str, n| {
        let v = version(n);
        format!(r##"{{"name":"{name}","artifact":{v},"content":"# Pebble","versions":[{v}]}}"##)
    };
    t.ask(ask("harbour", None));
    t.ask(ask("pebble", Some(2)));
    t.answer("artifact_get", &got("harbour", 1));
    assert!(t.table.said.is_empty());
    let input = t.answer("artifact_get", &got("pebble", 2));
    assert_eq!(input, format!(r#"{{{BOT},"name":"pebble","version":2}}"#));
    assert!(matches!(&t.table.said[..], [Heard::Artifact { name, got: Ok(a), .. }]
        if name == "pebble" && a.content == "# Pebble" && a.this.version == 2));
    t.ask(Ask::Left);
    t.event(&format!(r#"{{"type":"artifacts.changed","data":{{{BOT}}}}}"#));
    assert!(t.table.calls.is_empty());
}

#[test]
fn what_was_read_last_shows_while_the_link_is_down() {
    let ask = |version| Ask::Artifact {
        bot: bot(),
        name: "pebble".into(),
        version,
    };
    let v = version(2);
    let one = format!(r##"{{"name":"pebble","artifact":{v},"content":"# Pebble","versions":[{v}]}}"##);
    let list = format!(r#"{{"artifacts":[{{"name":"pebble","newest":{v}}}],"files":[]}}"#);
    let mut t = Trial::<Area>::default();
    t.ask(Ask::List(bot()));
    t.answer("artifacts_list", &list);
    t.ask(ask(None));
    t.answer("artifact_get", &one);

    // The next start, without the link.
    let mut next = Trial::<Area>::default();
    next.table.kept = t.table.kept;
    next.ask(Ask::List(bot()));
    next.ask(ask(None));
    assert!(matches!(&next.table.said[..], [Heard::Listed { all: Ok(all), .. }, Heard::Artifact { got: Ok(a), .. }]
        if all.artifacts.len() == 1 && a.content == "# Pebble"));
    next.ask(ask(Some(1)));
    assert_eq!(next.table.said.len(), 2, "another version isn't what was read");
    next.refuse("artifacts_list", CallError::offline());
    assert_eq!(next.table.kept.len(), 2);
    let gone = |code: &str| CallError {
        code: code.into(),
        ..CallError::offline()
    };
    next.ask(ask(None));
    next.refuse("artifact_get", gone("offline"));
    next.refuse("artifact_get", gone("not_found"));
    next.connected(false);
    next.refuse("artifacts_list", gone("forbidden"));
    assert!(next.table.kept.is_empty(), "nothing stays of what is gone");
}

#[test]
fn a_long_table_is_read_no_further_than_it_shows() {
    let mut file = b"place,tide\n".to_vec();
    while file.len() < 9 << 20 {
        file.extend_from_slice(b"\"Pier, old\",12\n");
    }
    let mut t = Trial::<Area>::default();
    t.ask(look("tides.csv", "text/csv"));
    let pieces = show(&mut t, &file, "tides.csv", "text/csv");
    assert!(pieces <= 10, "{pieces}: 256 KB, then 512 KB each");
    let seen = looked(&mut t);
    assert_eq!((seen.size, seen.cut), (file.len() as u64, Some(TABLE_MOST)));
    let Doc::Table(table) = seen.doc else { panic!() };
    assert_eq!((table.rows(), table.columns(), table.more), (10_000, 2, true));
    assert_eq!(table.cell(1, 0), "Pier, old");
    assert_eq!(table.cell(1, 2), "");
}

#[test]
fn a_look_goes_on_where_the_link_cut_it() {
    let file = vec![b'a'; 600 * 1024];
    let mut t = Trial::<Area>::default();
    t.ask(look("a.txt", "text/plain"));
    let first = piece(r#"{"offset":0,"length":262144}"#, &file, "a.txt", "text/plain");
    t.answer("attachment_get", &first);
    t.back();
    t.refuse("attachment_get", CallError::offline());
    assert!(matches!(t.table.said.remove(0), Heard::Looked { got: Err(Trouble::Offline), .. }));
    assert!(t.table.calls.is_empty());
    t.connected(true);
    assert!(t.table.calls[0].1.contains(r#""offset":262144"#));
    show(&mut t, &file, "a.txt", "text/plain");
    let seen = looked(&mut t);
    assert!(matches!(seen.doc, Doc::Text(all) if all.len() == file.len()) && seen.cut.is_none());
}

#[test]
fn an_older_workspace_sends_the_whole_file() {
    let mut t = Trial::<Area>::default();
    t.ask(look("a.json", "text/plain"));
    let data = b64::standard(br#"{"tide":[1,2]}"#);
    let all = format!(r#"{{"name":"a.json","mime":"text/plain","bytes":14,"dataB64":"{data}"}}"#);
    t.answer("attachment_get", &all);
    t.back();
    assert!(matches!(looked(&mut t).doc, Doc::Json(_)));
}

// ---- Spreadsheets ----

/// A zip of these, each deflated.
fn zipped(files: &[(&str, &str)]) -> Vec<u8> {
    let (mut out, mut dir) = (Vec::new(), Vec::new());
    for (name, text) in files {
        let packed = miniz_oxide::deflate::compress_to_vec(text.as_bytes(), 6);
        let at = out.len() as u32;
        let mut sizes = Vec::new();
        sizes.extend_from_slice(&(packed.len() as u32).to_le_bytes());
        sizes.extend_from_slice(&(text.len() as u32).to_le_bytes());
        sizes.extend_from_slice(&(name.len() as u16).to_le_bytes());
        sizes.extend_from_slice(&[0; 2]);
        out.extend_from_slice(b"PK\x03\x04\x14\0\0\0\x08\0\0\0\0\0\0\0\0\0");
        out.extend_from_slice(&sizes);
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(&packed);
        dir.extend_from_slice(b"PK\x01\x02\x14\0\x14\0\0\0\x08\0\0\0\0\0\0\0\0\0");
        dir.extend_from_slice(&sizes);
        dir.extend_from_slice(&[0; 10]);
        dir.extend_from_slice(&at.to_le_bytes());
        dir.extend_from_slice(name.as_bytes());
    }
    let (at, n) = (out.len() as u32, files.len() as u16);
    out.extend_from_slice(&dir);
    out.extend_from_slice(b"PK\x05\x06\0\0\0\0");
    out.extend_from_slice(&n.to_le_bytes());
    out.extend_from_slice(&n.to_le_bytes());
    out.extend_from_slice(&(dir.len() as u32).to_le_bytes());
    out.extend_from_slice(&at.to_le_bytes());
    out.extend_from_slice(&[0; 2]);
    out
}

const BOOK: &str = r#"<?xml version="1.0"?><workbook><sheets>
<sheet name="Tides &amp; piers" sheetId="1" r:id="rId1"/><sheet name="Old" state="hidden" r:id="rId2"/>
<sheet name="Fares" r:id="rId3"/></sheets></workbook>"#;
const LINKS: &str = r#"<Relationships><Relationship Id="rId1" Target="worksheets/a.xml"/>
<Relationship Id="rId2" Target="worksheets/b.xml"/><Relationship Target="/xl/worksheets/c.xml" Id="rId3"/></Relationships>"#;
const STYLES: &str = r#"<styleSheet><numFmts><numFmt numFmtId="170" formatCode="0.0%"/>
<numFmt numFmtId="171" formatCode="&quot;day&quot; 0"/></numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs>
<cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="170"/><xf numFmtId="171"/></cellXfs></styleSheet>"#;
const STRINGS: &str = r#"<sst><si><t>Pier</t></si><si><r><t>Old </t></r><r><t xml:space="preserve">quay_x000A_</t></r><rPh><t>no</t></rPh></si><si/></sst>"#;
const SHEET: &str = r#"<x:worksheet><x:sheetData><x:row r="1"><x:c r="A1" t="s"><x:v>0</x:v></x:c><x:c r="C1" t="s"><x:v>1</x:v></x:c></x:row>
<!-- <x:row r="9"> --><x:row r="3"><x:c r="A3" s="1"><x:v>46014</x:v></x:c><x:c r="B3" s="1"><x:v>46014.75</x:v></x:c><x:c r="C3" s="2"><x:v>0.125</x:v></x:c>
<x:c r="D3" s="3"><x:v>0.30000000000000004</x:v></x:c><x:c r="E3" t="b"><x:v>1</x:v></x:c><x:c r="F3" t="inlineStr"><x:is><x:t>a &lt; b</x:t></x:is></x:c>
<x:c r="G3"><x:f>1+1</x:f><x:v>1e30</x:v></x:c></x:row><x:row r="4"/></x:sheetData></x:worksheet>"#;

fn workbook(third: &str) -> Vec<u8> {
    zipped(&[
        ("xl/workbook.xml", BOOK),
        ("xl/_rels/workbook.xml.rels", LINKS),
        ("xl/styles.xml", STYLES),
        ("xl/sharedStrings.xml", STRINGS),
        ("xl/worksheets/a.xml", SHEET),
        ("xl/worksheets/b.xml", SHEET),
        ("xl/worksheets/c.xml", third),
    ])
}

#[test]
fn a_workbook_shows_its_cells_as_excel_does() {
    let file = workbook("<worksheet><row><c><v>7</v></c></row></worksheet>");
    let book = Workbook::open(&&file[..]).unwrap();
    let names: Vec<_> = book.sheets.iter().map(|s| &*s.name).collect();
    assert_eq!(names, ["Tides & piers", "Fares"]);
    let table = book.read(&&file[..], 0, table::MAX_ROWS).unwrap();
    let rows: Vec<Vec<_>> = (0..table.rows()).map(|r| table.row(r).collect()).collect();
    assert_eq!(
        rows,
        [
            vec!["Pier", "", "Old quay\n"],
            vec![],
            vec!["2025-12-23", "2025-12-23 18:00", "12.5%", "0.3", "TRUE", "a < b", "1e+30"],
        ]
    );
    assert_eq!(book.read(&&file[..], 1, 9).unwrap().cell(0, 0), "7");
    assert!(matches!(Workbook::open(&&b"no zip at all, but long enough"[..]), Err(Fault::Says(_))));
}

/// The first sheet's rows of a workbook with these parts.
fn sheet_of(files: &[(&str, &str)]) -> Vec<Vec<String>> {
    let file = zipped(files);
    let book = Workbook::open(&&file[..]).unwrap();
    let table = book.read(&&file[..], 0, table::MAX_ROWS).unwrap();
    let row = |r| table.row(r).map(String::from).collect();
    (0..table.rows()).map(row).collect()
}

#[test]
fn cells_without_a_position_stand_after_the_empty_ones_before_them() {
    let sheet = r#"<sheetData><row><c/><c s="1"/><c><v>42</v></c><c r="F1"/><c><v>7</v></c></row></sheetData>"#;
    let rows = sheet_of(&[("xl/workbook.xml", "<sheet/>"), ("xl/worksheets/sheet1.xml", sheet)]);
    assert_eq!(rows, [["", "", "42", "", "", "", "7"]]);
}

#[test]
fn an_empty_tag_has_no_text() {
    let rows = sheet_of(&[
        ("xl/workbook.xml", "<sheet/>"),
        ("xl/sharedStrings.xml", "<sst>\n<si>\n  <t/>\n</si><si><t>Pier</t></si>\n</sst>"),
        // Were its cells' styles still being read, the last would be a date.
        ("xl/styles.xml", "<cellXfs count=\"0\"/>\n<other><xf numFmtId=\"14\"/></other>"),
        (
            "xl/worksheets/sheet1.xml",
            "<row><c t=\"s\">\n <v>0</v></c><c t=\"inlineStr\"><is>\n  <t/>\n</is></c><c>\n  <v/>\n</c>
             <c t=\"s\"><v>1</v></c><c><v>9</v></c></row>",
        ),
    ]);
    assert_eq!(rows, [["", "", "", "Pier", "9"]]);
}

#[test]
fn a_workbook_is_read_however_it_is_packed() {
    let book = r#"<workbook xmlns:ns1="r"><sheet name="Fares" ns1:id="b"/></workbook>"#;
    let strings = "<sst><si><t>Pier</t></si></sst>";
    let sheet = r#"<row><c t="s"><v>0</v></c></row>"#;
    let other = "<row><c><v>1</v></c></row>";
    for target in [
        "../xl/worksheets/My%20sheet.xml",
        "xl/worksheets/My sheet.xml",
        "worksheets\\my sheet.xml",
        "/XL/Worksheets/./My%20Sheet.xml",
    ] {
        let links = format!(
            r#"<Relationship Id="s" Type="http://x/sharedStrings" Target="words.xml"/><Relationship Id="b" Target="{target}"/>"#
        );
        for (words, sheet_at) in [
            ("xl/SharedStrings.xml", "xl/worksheets/My sheet.xml"),
            ("xl/Words.xml", "xl\\Worksheets\\My%20sheet.xml"),
        ] {
            let rows = sheet_of(&[
                ("xl/Workbook.xml", book),
                ("xl/_rels/Workbook.xml.rels", &links),
                (words, strings),
                ("xl/worksheets/sheet1.xml", other),
                (sheet_at, sheet),
            ]);
            assert_eq!(rows, [["Pier"]], "{target} {words}");
        }
    }
}

#[test]
fn plain_text_and_comments_are_read_as_such_wherever_a_sheet_is_cut() {
    let strings = "<!-- don't --><sst><si><t>a <![CDATA[< 'b' &amp;]]> &gt; c</t></si></sst>";
    // Longer than the pieces it inflates in, so that some are cut within a comment or a CDATA.
    let row = r#"<row><!-- <c><v>9</v></c> isn't --><c t="s"><v>0</v></c><c t="inlineStr"><is><t>é<![CDATA[<row> it's]]><!-- no --></t></is></c></row>"#;
    let sheet = row.repeat(5_000);
    let rows = sheet_of(&[
        ("xl/workbook.xml", "<sheet/>"),
        ("xl/sharedStrings.xml", strings),
        ("xl/worksheets/sheet1.xml", &sheet),
    ]);
    assert_eq!(rows.len(), 5_000);
    assert!(rows.iter().all(|r| *r == ["a < 'b' &amp; > c", "é<row> it's"]));
}

#[test]
fn only_a_dates_format_makes_a_date() {
    let codes = ["Standard", "0_d", "*s0", "0;[Red]d", "dd/mm/yy"];
    let mut styles = String::from("<numFmts>");
    let mut cells = String::from("<row>");
    let mut used = String::from("<cellXfs>");
    for (i, code) in codes.iter().enumerate() {
        styles += &format!(r#"<numFmt numFmtId="{}" formatCode="{code}"/>"#, 170 + i);
        used += &format!(r#"<xf numFmtId="{}"/>"#, 170 + i);
        cells += &format!(r#"<c s="{i}"><v>42</v></c>"#);
    }
    let styles = format!("{styles}</numFmts>{used}</cellXfs>");
    let cells = format!(r#"{cells}<c s="4"><v>0.5</v></c></row>"#);
    let shown = |book| {
        sheet_of(&[
            ("xl/workbook.xml", book),
            ("xl/styles.xml", &styles),
            ("xl/worksheets/sheet1.xml", &cells),
        ])
    };
    assert_eq!(shown("<sheet/>"), [["42", "42", "42", "42", "1900-02-10", "12:00"]]);
    let mac = shown(r#"<workbookPr date1904="1"/><sheet/>"#);
    assert_eq!(mac, [["42", "42", "42", "42", "1904-02-12", "12:00"]]);
}

#[test]
fn a_sheet_opens_without_the_rest_of_its_workbook() {
    use std::fmt::Write;
    let mut sheet = String::from("<worksheet><sheetData>");
    let mut n = 7u64;
    for r in 1..=200_000 {
        n = n.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
        let _ = write!(sheet, r#"<row r="{r}"><c r="A{r}"><v>{n}</v></c><c r="B{r}"><v>{r}</v></c></row>"#);
    }
    sheet.push_str("</sheetData></worksheet>");
    let file = workbook(&sheet);
    assert!(file.len() > 2 << 20);
    let mut t = Trial::<Area>::default();
    t.ask(look("tides.xlsx", kind::XLSX));
    show(&mut t, &file, "tides.xlsx", kind::XLSX);
    let Doc::Book { sheets, at, .. } = looked(&mut t).doc else {
        panic!()
    };
    assert_eq!((sheets.len(), at), (2, 0));
    t.ask(Ask::Sheet {
        file: "F1".into(),
        sheet: 1,
    });
    let pieces = show(&mut t, &file, "tides.xlsx", kind::XLSX);
    assert!(pieces <= 2, "{pieces}");
    let Doc::Book { at: 1, table, .. } = looked(&mut t).doc else {
        panic!()
    };
    assert_eq!((table.rows(), table.more, table.cell(9_999, 1)), (10_000, true, "10000"));
}

// ---- Kept on this computer ----

fn take(to: To) -> Ask {
    Ask::Take {
        bot: bot(),
        file: "F1".into(),
        name: "notes.md".into(),
        mime: "text/plain".into(),
        to,
    }
}

fn place(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("files-{}", crate::space::random_id()));
    std::fs::create_dir(&dir).unwrap();
    dir.join(name)
}

fn took(t: &Trial<Area>) -> Result<PathBuf, String> {
    match t.table.said.last() {
        Some(Heard::Took { result, .. }) => result.clone(),
        other => panic!("{other:?}"),
    }
}

/// A server that sends each of `answers` to one request, and what it was asked.
fn server(answers: Vec<Vec<u8>>) -> (String, std::thread::JoinHandle<Vec<String>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let at = format!("http://{}", listener.local_addr().unwrap());
    let run = move || {
        let mut asked = Vec::new();
        for answer in answers {
            let (mut to, _) = listener.accept().unwrap();
            let mut got = vec![0; 4096];
            let n = to.read(&mut got).unwrap();
            asked.push(String::from_utf8_lossy(&got[..n]).into_owned());
            let _ = to.write_all(&answer);
        }
        asked
    };
    (at, std::thread::spawn(run))
}

fn link(url: &str, bytes: usize) -> String {
    format!(
        r#"{{"attachmentId":"F1","name":"notes.md","mime":"text/plain","bytes":{bytes},"expiresAtMs":1,"url":"{url}"}}"#
    )
}

#[test]
fn a_cut_download_goes_on_with_a_fresh_link() {
    let head = |status: &str, more: &str| format!("HTTP/1.1 {status}\r\n{more}connection: close\r\n\r\n");
    let (at, asked) = server(vec![
        (head("200 OK", "content-length: 10\r\n") + "01234").into(),
        head("403 Forbidden", "content-length: 0\r\n").into(),
        (head("206 Partial Content", "content-length: 5\r\ncontent-range: bytes 5-9/10\r\n") + "56789").into(),
    ]);
    let to = place("notes.md");
    let mut t = Trial::<Area>::default();
    t.ask(take(To::Save(to.clone())));
    t.answer("attachment_link", &link(&format!("{at}/a"), 10));
    // The first is the progress it tells; then the thread, at its end for want of a fresh link.
    t.back();
    assert!(!matches!(t.table.said.last(), Some(Heard::Took { .. })));
    let waits = t.table.later.iter().position(|l| matches!(l.1, Tag::Ended(..))).unwrap();
    let (_, tag) = t.table.later.remove(waits);
    super::super::Area::back(&mut t.area, &mut t.table, tag);
    t.answer("attachment_link", &link(&format!("{at}/b"), 10));
    while !matches!(t.table.said.last(), Some(Heard::Took { .. })) {
        t.back();
    }
    assert_eq!(took(&t), Ok(to.clone()));
    assert_eq!(std::fs::read(&to).unwrap(), b"0123456789");
    let asked = asked.join().unwrap();
    assert!(asked[1].contains("range: bytes=5-") && asked[2].starts_with("GET /b "));
    std::fs::remove_dir_all(to.parent().unwrap()).unwrap();
}

/// Threads run by themselves here, unlike at a trial's desk: a transfer in pieces waits for them.
#[derive(Default)]
struct Busy {
    calls: Vec<(String, String, Tag)>,
    said: Vec<Heard>,
    ends: Vec<std::sync::mpsc::Receiver<Tag>>,
}

impl Desk<Area> for Busy {
    fn call(&mut self, tool: &str, input: &str, _: Duration, tag: Tag) {
        self.calls.push((tool.into(), input.into(), tag));
    }
    fn say(&mut self, heard: Heard) {
        self.said.push(heard);
    }
    fn address(&self) -> &str {
        "http://devbox:4790"
    }
    fn home(&self) -> &std::path::Path {
        std::path::Path::new("/nowhere")
    }
    fn keep(&mut self, _: &str, _: &str) {}
    fn kept(&self, _: &str) -> Option<String> {
        None
    }
    fn later(&mut self, _: Duration, _: Tag) {}
    fn aside(&mut self, _: &str, run: Box<dyn FnOnce() -> Tag + Send>) {
        let (send, end) = channel();
        std::thread::spawn(move || send.send(run()));
        self.ends.push(end);
    }
    fn send(&mut self, _: &str) {}
}

#[test]
fn without_a_link_a_file_comes_in_pieces() {
    use super::super::Area as _;
    let file: Vec<u8> = (0..1_500_000u32).map(|n| n as u8).collect();
    let to = place("notes.md");
    let (mut area, mut desk) = (Area::default(), Busy::default());
    area.ask(&mut desk, take(To::Save(to.clone())));
    let (_, _, tag) = desk.calls.remove(0);
    let unknown = CallError {
        code: "unknown_tool".into(),
        ..CallError::offline()
    };
    area.answer(&mut desk, tag, Err(unknown));
    comes_in_pieces(&mut area, &mut desk, &file, &to);
}

fn comes_in_pieces(area: &mut Area, desk: &mut Busy, file: &[u8], to: &PathBuf) {
    use super::super::Area as _;
    let start = Instant::now();
    // The later of two first: they may come in any order.
    while let Some((_, input, tag)) = desk.calls.pop() {
        let got = piece(&input, file, "notes.md", "text/plain");
        area.answer(desk, tag, Ok(Json::parse_str(&got).unwrap()));
        assert!(start.elapsed().as_secs() < 20);
    }
    let end = desk.ends.remove(0).recv_timeout(Duration::from_secs(5));
    area.back(desk, end.expect("every piece was asked for"));
    assert!(matches!(desk.said.last(), Some(Heard::Took { result: Ok(p), .. }) if p == to));
    assert!(std::fs::read(to).unwrap() == file);
    std::fs::remove_dir_all(to.parent().unwrap()).unwrap();
}

#[test]
fn a_link_that_gives_not_a_byte_leaves_the_whole_file_to_the_pieces() {
    use super::super::Area as _;
    let file: Vec<u8> = (0..1_500_000u32).map(|n| n as u8).collect();
    let to = place("notes.md");
    let (mut area, mut desk) = (Area::default(), Busy::default());
    area.ask(&mut desk, take(To::Save(to.clone())));
    let (_, _, tag) = desk.calls.remove(0);
    // A workspace at a plain http address that isn't this computer: no file is read over that.
    let link = link("http://192.0.2.1:4790/files/F1", file.len());
    area.answer(&mut desk, tag, Ok(Json::parse_str(&link).unwrap()));
    let end = desk.ends.remove(0).recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(matches!(end, Tag::Ended(_, End::Nothing(_))));
    area.back(&mut desk, end);
    comes_in_pieces(&mut area, &mut desk, &file, &to);
}

#[test]
fn a_cancelled_transfer_leaves_nothing() {
    use super::super::Area as _;
    let to = place("notes.md");
    let (mut area, mut desk) = (Area::default(), Busy::default());
    area.ask(&mut desk, take(To::Save(to.clone())));
    let (_, _, tag) = desk.calls.remove(0);
    let unknown = CallError {
        code: "unknown_tool".into(),
        ..CallError::offline()
    };
    area.answer(&mut desk, tag, Err(unknown));
    area.ask(&mut desk, Ask::Cancel("F1".into()));
    assert!(matches!(desk.said.last(), Some(Heard::Took { result: Err(w), .. }) if w.is_empty()));
    let end = desk.ends.remove(0).recv_timeout(Duration::from_secs(20)).unwrap();
    area.back(&mut desk, end);
    assert_eq!(desk.said.len(), 2, "said once");
    let dir = to.parent().unwrap();
    assert_eq!(std::fs::read_dir(dir).unwrap().count(), 0);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn what_isnt_there_for_this_person_says_so() {
    let mut t = Trial::<Area>::default();
    t.ask(take(To::Downloads));
    let gone = CallError {
        code: "not_found".into(),
        message: "This file was deleted.".into(),
        ..CallError::offline()
    };
    t.refuse("attachment_link", gone);
    assert_eq!(took(&t), Err("This file was deleted.".into()));
}

#[test]
fn a_kept_file_never_runs() {
    use kind::{opened_name, safe_name};
    assert_eq!(safe_name("run.command", "text/plain"), "run.command.txt");
    assert_eq!(safe_name("../../.bashrc", "text/plain"), "_.._.bashrc.txt");
    assert_eq!(safe_name("photo.JPG", "image/jpeg"), "photo.JPG");
    // A chat's picture says only that it is one.
    assert_eq!(safe_name("photo.jpg", "image/*"), "photo.jpg");
    assert_eq!(safe_name("Screenshot 2", "image/*"), "Screenshot 2.png");
    assert_eq!(safe_name("run.command", "image/*"), "run.command.png");
    assert_eq!(opened_name("tool.py", "text/plain"), "tool.py.txt");
    assert_eq!(kind::numbered("a.tar.gz", 2), "a.tar (2).gz");
    assert_eq!(Show::of("a.RS", "text/plain"), Show::Code("rust"));
}

// ---- Reports in the browser ----

const HOST: &str = "\r\nhost: ";

/// What the port answers to a request for `at`, with these further fields.
fn get(at: &str, fields: &str) -> String {
    let (host, path) = at.strip_prefix("http://").unwrap().split_once('/').unwrap();
    let host = if fields.contains(HOST) { "" } else { &format!("{HOST}{host}") };
    let to = at.strip_prefix("http://").unwrap().split('/').next().unwrap();
    let mut door = std::net::TcpStream::connect(to).unwrap();
    write!(door, "GET /{path} HTTP/1.1{host}{fields}\r\n\r\n").unwrap();
    let mut got = String::new();
    door.read_to_string(&mut got).unwrap();
    got
}

fn between<'a>(text: &'a str, from: &str, to: &str) -> &'a str {
    text.split_once(from).unwrap().1.split_once(to).unwrap().0
}

fn report(html: &str) -> Arc<Artifact> {
    Arc::new(Artifact {
        name: "harbour".into(),
        this: Version {
            version: 1,
            title: "Boats & <b>tides</b>".into(),
            format: "html".into(),
            by: "Lead".into(),
            at: Time(0),
            bytes: html.len() as u64,
        },
        content: html.into(),
        versions: Vec::new(),
    })
}

fn page(t: &mut Trial<Area>, html: &str) -> String {
    t.ask(Ask::Page(report(html)));
    match t.table.said.pop() {
        Some(Heard::Page { at: Ok(at), .. }) => at,
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_web_report_answers_its_first_browser_alone() {
    let mut t = Trial::<Area>::default();
    let at = page(&mut t, "<!DOCTYPE html><p>Low water</p>");
    let elsewhere = get(&at, "\r\nhost: harbour.example");
    assert!(elsewhere.starts_with("HTTP/1.1 400"), "a page playing a name of its own");
    let outer = get(&at, "");
    assert!(outer.starts_with("HTTP/1.1 200") && !outer.contains("Low water"));
    assert!(outer.contains("<title>Boats &#38; &#60;b&#62;tides"));
    let cookie = between(&outer, "set-cookie: ", ";");
    assert!(get(&at, "").starts_with("HTTP/1.1 404"), "someone else read the address");
    assert!(get(&at, &format!("\r\ncookie: a=b; {cookie}")).starts_with("HTTP/1.1 200"), "a reload");

    let inner = format!("{at}{}", between(&outer, "<iframe src=\"", "\""));
    let framed = get(&inner, "\r\nsec-fetch-dest: iframe");
    assert!(framed.contains("sandbox allow-scripts") && framed.contains("connect-src 'none'"));
    assert!(framed.contains("\r\n\r\n<!DOCTYPE html><script>(() => {"));
    assert!(framed.ends_with("</script><p>Low water</p>"));
    let key = between(&framed, "key: \"", "\"");
    assert!(outer.contains(&format!("key !== \"{key}\"")));
    let alone = get(&inner, "\r\nsec-fetch-dest: document");
    assert!(alone.starts_with("HTTP/1.1 404"), "by itself it could leave");
}

#[test]
fn the_newest_web_reports_answer_until_the_app_is_done_with_them() {
    let mut t = Trial::<Area>::default();
    let all: Vec<_> = (0..9).map(|n| page(&mut t, &format!("<p>{n}</p>"))).collect();
    assert!(get(&all[0], "").starts_with("HTTP/1.1 404"));
    assert!(get(&all[1], "").starts_with("HTTP/1.1 200"));
    let host = between(&all[0], "http://", "/").to_string();
    drop(t);
    let end = Instant::now() + Duration::from_secs(10);
    while std::net::TcpStream::connect(&host).is_ok() {
        assert!(Instant::now() < end, "it still listens");
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn a_web_report_gets_no_frames_of_its_own() {
    let mut t = Trial::<Area>::default();
    let html = "<IFRAME src=a></iframe><frames><embed/><p>5 < 6 é</p><object\ndata=b>";
    let at = page(&mut t, html);
    let outer = get(&at, "");
    let framed = get(&format!("{at}{}", between(&outer, "<iframe src=\"", "\"")), "");
    let end = framed.rsplit("</script>").next().unwrap();
    assert_eq!(
        end,
        "<fleetd-removed-IFRAME src=a></iframe><frames><fleetd-removed-embed/><p>5 < 6 é</p><fleetd-removed-object\ndata=b>"
    );
}

#[test]
fn a_report_in_the_window_answers_its_two_addresses_while_it_is_open() {
    let of = report("<!doctype html><p>Low water</p>");
    let framed = web::Framed::new(&of).unwrap();
    let at = framed.address();
    let (csp, outer) = framed.answer(&at).unwrap();
    assert!(csp.contains("frame-src fleetd-report:;") && !outer.contains("Low water"));
    let inner = format!("{at}{}", between(&outer, "<iframe src=\"", "\""));
    let (csp, page) = framed.answer(&inner).unwrap();
    assert!(csp.starts_with(web::CSP) && page.ends_with("</script><p>Low water</p>"));
    assert!(framed.allows(&at, true) && framed.allows(&format!("{inner}#tides"), false));
    let others = [&at[..at.len() - 1], &format!("{at}?a"), &format!("{inner}/"), "https://harbour.example/", ""];
    for other in others {
        assert!(framed.answer(other).is_none(), "{other}");
    }
    assert!(!framed.allows(&inner, true), "by itself it could leave");
    assert!(!framed.allows(&at, false));
    drop(of);
    assert!(framed.answer(&at).is_none());
}

/// The fence is today's app's, word for word: when that one is mended, this one is.
#[test]
fn the_fence_is_the_one_of_todays_app() {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../desktop/src/shared/artifactPage.ts");
    let theirs = std::fs::read_to_string(file).unwrap();
    let fence = between(&theirs, "=> `<script>", "</script>`;")
        .replace("${ARTIFACT_LINK}", "fleetdArtifactLink")
        .replace("${ARTIFACT_SAVE}", "fleetdArtifactSave")
        .replace("${ARTIFACT_USED}", "fleetdArtifactUsed")
        .replace("${key}", "{key}");
    assert!(fence == include_str!("fence.js"), "artifactPage.ts has another fence than fence.js");
    let csp = between(&theirs, "ARTIFACT_CSP = [", "].join").lines().map(str::trim);
    let csp: Vec<_> = csp.filter(|l| l.starts_with('"')).map(|l| l.trim_matches([',', '"'])).collect();
    assert_eq!(csp.join("; "), web::CSP);
}
