//! A zip read by byte ranges (an Excel workbook is one): its directory from the file's end, then only the entries a view
//! needs, inflated a piece at a time, so a sheet's first rows never wait for its last or for the workbook's pictures.
//! Stored and deflated entries, as every spreadsheet app writes; no zip64, which a chat's file is too small for.

use miniz_oxide::inflate::stream::{InflateState, inflate};
use miniz_oxide::{DataFormat, MZFlush, MZStatus};

use super::source::{Fault, Ranged};

pub struct Entry {
    pub name: String,
    method: u16,
    compressed: u64,
    /// Where its local header starts.
    local: u64,
}

const NOT_ONE: &str = "This isn’t a spreadsheet fleetd can read.";
const DAMAGED: &str = "This spreadsheet’s contents are damaged.";

const END: u32 = 0x0605_4b50;
const CENTRAL: u32 = 0x0201_4b50;
const LOCAL: u32 = 0x0403_4b50;
/// The end record, and the longest comment after it.
const TAIL: u64 = 22 + 0xffff;
/// How much of an entry one read asks for.
const STEP: u64 = 256 * 1024;

fn u16_at(b: &[u8], at: usize) -> u16 {
    let get = |i: usize| b.get(at + i).copied().unwrap_or(0);
    u16::from_le_bytes([get(0), get(1)])
}

fn u32_at(b: &[u8], at: usize) -> u32 {
    u32::from(u16_at(b, at)) | u32::from(u16_at(b, at + 2)) << 16
}

pub fn entries(file: &impl Ranged) -> Result<Vec<Entry>, Fault> {
    let size = file.size();
    let from = size.saturating_sub(TAIL);
    let tail = file.range(from, size - from)?;
    let end = (0..tail.len().saturating_sub(21))
        .rev()
        .find(|at| u32_at(&tail, *at) == END)
        .ok_or(Fault::Says(NOT_ONE))?;
    let count = u16_at(&tail, end + 10);
    let length = u64::from(u32_at(&tail, end + 12));
    let offset = u64::from(u32_at(&tail, end + 16));
    if offset + length > size {
        return Err(Fault::Says(DAMAGED));
    }
    // The directory is usually in the tail already read.
    let dir = if offset >= from {
        let at = (offset - from) as usize;
        tail[at..at + length as usize].to_vec()
    } else {
        file.range(offset, length)?
    };
    let mut out = Vec::new();
    let mut at = 0;
    for _ in 0..count {
        if at + 46 > dir.len() || u32_at(&dir, at) != CENTRAL {
            return Err(Fault::Says(DAMAGED));
        }
        let name = usize::from(u16_at(&dir, at + 28));
        let name_of = dir.get(at + 46..at + 46 + name).unwrap_or_default();
        out.push(Entry {
            name: String::from_utf8_lossy(name_of).into_owned(),
            method: u16_at(&dir, at + 10),
            compressed: u64::from(u32_at(&dir, at + 20)),
            local: u64::from(u32_at(&dir, at + 42)),
        });
        at += 46 + name + usize::from(u16_at(&dir, at + 30)) + usize::from(u16_at(&dir, at + 32));
    }
    Ok(out)
}

/// The entry's bytes as they inflate; `take` hears each part and says whether to go on.
pub fn read(
    file: &impl Ranged,
    entry: &Entry,
    mut take: impl FnMut(&[u8]) -> bool,
) -> Result<(), Fault> {
    if !matches!(entry.method, 0 | 8) {
        return Err(Fault::Says("This spreadsheet is packed in a way fleetd can’t read."));
    }
    let head = file.range(entry.local, 30)?;
    if u32_at(&head, 0) != LOCAL {
        return Err(Fault::Says(DAMAGED));
    }
    let start = entry.local + 30 + u64::from(u16_at(&head, 26)) + u64::from(u16_at(&head, 28));
    let (mut at, end) = (start, start + entry.compressed);
    let mut state = InflateState::new_boxed(DataFormat::Raw);
    let mut out = vec![0; 64 * 1024];
    while at < end {
        let piece = file.range(at, STEP.min(end - at)).map_err(|e| match e {
            // As much again as there was: read from its start each time, an entry still costs no more than twice itself.
            Fault::Need(n) => Fault::Need(n.start..end.min(n.start + STEP.max(n.start - start))),
            e => e,
        })?;
        if piece.is_empty() {
            return Err(Fault::Says(DAMAGED));
        }
        at += piece.len() as u64;
        if entry.method == 0 {
            if !take(&piece) {
                return Ok(());
            }
            continue;
        }
        let mut rest = &piece[..];
        loop {
            let did = inflate(&mut state, rest, &mut out, MZFlush::None);
            rest = &rest[did.bytes_consumed..];
            if did.bytes_written > 0 && !take(&out[..did.bytes_written]) {
                return Ok(());
            }
            match did.status {
                Ok(MZStatus::StreamEnd) => return Ok(()),
                Ok(_) if did.bytes_written == out.len() || !rest.is_empty() => {
                    if did.bytes_consumed == 0 && did.bytes_written == 0 {
                        return Err(Fault::Says(DAMAGED));
                    }
                }
                Ok(_) | Err(miniz_oxide::MZError::Buf) => break,
                Err(_) => return Err(Fault::Says(DAMAGED)),
            }
        }
    }
    Ok(())
}

/// The whole entry as text, `most` bytes at most: past those it is cut.
pub fn text(file: &impl Ranged, entry: Option<&Entry>, most: usize) -> Result<String, Fault> {
    let mut all = Vec::new();
    if let Some(entry) = entry {
        read(file, entry, |part| {
            all.extend_from_slice(part);
            all.len() < most
        })?;
    }
    Ok(match String::from_utf8(all) {
        Ok(text) => text,
        Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
    })
}
