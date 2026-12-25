//! A recording's WebM as an MP4: macOS decodes its pictures (VP9), but reads them from an MP4 alone. The pictures stay as
//! they are; only the box around them is another. The file comes from a bot's computer, so nothing in it is trusted.

/// What a WebM holds, of its first video.
struct Reel<'a> {
    size: (u16, u16),
    /// Each picture, when it shows in ms, and whether it stands by itself.
    frames: Vec<(u32, &'a [u8], bool)>,
}

const SEGMENT: u32 = 0x1853_8067;
const CLUSTER: u32 = 0x1F43_B675;
const TRACKS: u32 = 0x1654_AE6B;
/// More pictures than this is no recording of ours: ten hours at thirty a second.
const MOST: usize = 1_080_000;

/// The first element of `of`: its name, what it holds, and what is after it. One of an unknown length holds the rest.
fn element(of: &[u8]) -> Option<(u32, &[u8], &[u8])> {
    let wide = of.first()?.leading_zeros() as usize + 1;
    let name = of.get(..wide).filter(|_| wide <= 4)?;
    let name = name.iter().fold(0, |n, b| n << 8 | u32::from(*b));
    let of = &of[wide..];
    let wide = of.first()?.leading_zeros() as usize + 1;
    let long = of.get(..wide).filter(|_| wide <= 8)?;
    let mask = (1u64 << (7 * wide)) - 1;
    let long = long.iter().fold(0, |n, b| n << 8 | u64::from(*b)) & mask;
    let of = &of[wide..];
    // One that was cut short holds what is here.
    let end = if long == mask { of.len() } else { usize::try_from(long).ok()?.min(of.len()) };
    Some((name, &of[..end], &of[end..]))
}

fn elements(mut of: &[u8]) -> impl Iterator<Item = (u32, &[u8])> {
    std::iter::from_fn(move || {
        let (name, inner, rest) = element(of)?;
        of = rest;
        Some((name, inner))
    })
}

fn number(of: &[u8]) -> Option<u64> {
    (of.len() <= 8).then(|| of.iter().fold(0, |n, b| n << 8 | u64::from(*b)))
}

fn child(of: &[u8], name: u32) -> Option<&[u8]> {
    elements(of).find(|(n, _)| *n == name).map(|(_, inner)| inner)
}

fn read(file: &[u8]) -> Option<Reel<'_>> {
    let segment = child(file, SEGMENT)?;
    let mut scale = 1_000_000;
    let mut track = None;
    let mut frames = Vec::new();
    for (name, inner) in elements(segment) {
        match name {
            // Info, and in it how many nanoseconds one of its ticks is.
            0x1549_A966 => scale = child(inner, 0x2A_D7B1).and_then(number).unwrap_or(scale),
            TRACKS => {
                let videos = elements(inner).filter(|(n, _)| *n == 0xAE).map(|(_, track)| track);
                let mut videos = videos.filter(|t| child(t, 0x86) == Some(b"V_VP9"));
                let video = videos.next()?;
                let side = |name| child(child(video, 0xE0)?, name).and_then(number);
                let size = (u16::try_from(side(0xB0)?).ok()?, u16::try_from(side(0xBA)?).ok()?);
                track = Some((child(video, 0xD7).and_then(number)?, size));
            }
            CLUSTER => {
                // Of an unknown length it holds the clusters after it as well.
                let mut from = 0;
                let mut inside = vec![inner];
                while let Some(of) = inside.pop() {
                    let mut rest = of;
                    while let Some((name, inner, after)) = element(rest) {
                        rest = after;
                        let block = match name {
                            0xE7 => {
                                from = number(inner)?;
                                continue;
                            }
                            0xA3 => Some((inner, None)),
                            // A group stands by itself when it names no picture before it.
                            0xA0 => child(inner, 0xA1).map(|b| (b, Some(child(inner, 0xFB).is_none()))),
                            CLUSTER => {
                                inside.push(after);
                                inside.push(inner);
                                break;
                            }
                            _ => None,
                        };
                        let Some((block, whole)) = block else { continue };
                        let (at, flags, frame) = block_of(block, track?.0)?;
                        let Some(frame) = frame else { continue };
                        let at = from.checked_add_signed(at.into())?.checked_mul(scale)? / 1_000_000;
                        frames.push((u32::try_from(at).ok()?, frame, whole.unwrap_or(flags & 0x80 != 0)));
                        if frames.len() > MOST {
                            return None;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    let size = track?.1;
    // It starts at a picture that stands by itself, and each comes after the one before.
    let first = frames.iter().position(|(_, _, whole)| *whole)?;
    frames.drain(..first);
    let runs = frames.windows(2).all(|two| two[0].0 <= two[1].0);
    // Eight bits a colour, one colour for four dots: what the workspace makes, and what every Mac decodes.
    let plain = frames[0].1.first().is_some_and(|b| b >> 4 == 0b1000);
    (runs && plain).then_some(Reel { size, frames })
}

/// A block's time in its cluster, its flags, and its picture if it is of this track.
fn block_of(block: &[u8], track: u64) -> Option<(i16, u8, Option<&[u8]>)> {
    let wide = block.first()?.leading_zeros() as usize + 1;
    let of = block.get(..wide).filter(|_| wide <= 8)?;
    let of = of.iter().fold(0, |n, b| n << 8 | u64::from(*b)) & ((1u64 << (7 * wide)) - 1);
    let &[a, b, flags] = block.get(wide..wide + 3)? else { return None };
    let frame = &block[wide + 3..];
    // Several pictures in one block is what sound does.
    let single = flags & 0x06 == 0 && !frame.is_empty();
    Some((i16::from_be_bytes([a, b]), flags, (of == track && single).then_some(frame)))
}

/// A box of an MP4: how long it is, its name, and what `fill` writes in it.
fn boxed(to: &mut Vec<u8>, name: &[u8; 4], fill: impl FnOnce(&mut Vec<u8>)) {
    let at = to.len();
    to.extend([0; 4]);
    to.extend(name);
    fill(to);
    let long = (to.len() - at) as u32;
    to[at..at + 4].copy_from_slice(&long.to_be_bytes());
}

fn words(to: &mut Vec<u8>, all: impl IntoIterator<Item = u32>) {
    all.into_iter().for_each(|n| to.extend(n.to_be_bytes()));
}

const SAME: [u32; 9] = [0x1_0000, 0, 0, 0, 0x1_0000, 0, 0, 0, 0x4000_0000];

/// The same video as an MP4, whose times are in ms; none when this is no video of the workspace's.
pub(super) fn repack(file: &[u8]) -> Option<Vec<u8>> {
    let Reel { size: (w, h), frames } = read(file)?;
    let count = frames.len() as u32;
    let bytes: usize = frames.iter().map(|(_, frame, _)| frame.len()).sum();
    // Its places are 32 bits wide.
    u32::try_from(bytes).ok().filter(|n| *n < u32::MAX / 2)?;
    // The last one stands as long as the one before it did.
    let mut lasts: Vec<u32> = frames.windows(2).map(|two| two[1].0 - two[0].0).collect();
    lasts.push(lasts.last().copied().unwrap_or(100));
    // The first shows at the start.
    let long = lasts.iter().try_fold(0u32, |sum, n| sum.checked_add(*n))?;
    let mut runs: Vec<(u32, u32)> = Vec::new();
    for last in lasts {
        match runs.last_mut() {
            Some((n, of)) if *of == last => *n += 1,
            _ => runs.push((1, last)),
        }
    }
    let whole = |i: &usize| frames[*i].2;
    let whole: Vec<u32> = (0..frames.len()).filter(whole).map(|i| i as u32 + 1).collect();
    let side = (u32::from(w) << 16, u32::from(h) << 16);

    let mut to = Vec::with_capacity(bytes + 4 * frames.len() + 4096);
    boxed(&mut to, b"ftyp", |to| to.extend(b"isom\0\0\x02\0isomiso2mp41"));
    let mut place = 0;
    boxed(&mut to, b"moov", |to| {
        boxed(to, b"mvhd", |to| {
            words(to, [0, 0, 0, 1000, long, 0x1_0000, 0x0100_0000, 0, 0]);
            words(to, SAME.into_iter().chain([0; 6]).chain([2]));
        });
        boxed(to, b"trak", |to| {
            boxed(to, b"tkhd", |to| {
                words(to, [3, 0, 0, 1, 0, long, 0, 0, 0, 0].into_iter().chain(SAME).chain([side.0, side.1]));
            });
            boxed(to, b"mdia", |to| {
                boxed(to, b"mdhd", |to| words(to, [0, 0, 0, 1000, long, 0x55C4_0000]));
                boxed(to, b"hdlr", |to| {
                    words(to, [0, 0]);
                    to.extend(b"vide");
                    to.extend([0; 13]);
                });
                boxed(to, b"minf", |to| {
                    boxed(to, b"vmhd", |to| words(to, [1, 0, 0]));
                    boxed(to, b"dinf", |to| {
                        boxed(to, b"dref", |to| {
                            words(to, [0, 1]);
                            boxed(to, b"url ", |to| words(to, [1]));
                        });
                    });
                    boxed(to, b"stbl", |to| {
                        boxed(to, b"stsd", |to| {
                            words(to, [0, 1]);
                            boxed(to, b"vp09", |to| {
                                words(to, [0, 1, 0, 0, 0, 0]);
                                words(to, [u32::from(w) << 16 | u32::from(h), 0x48_0000, 0x48_0000, 0]);
                                to.extend([0, 1]);
                                to.extend([0; 32]);
                                to.extend([0, 24, 0xFF, 0xFF]);
                                // Profile 0, level 4.1, 8 bits, 4:2:0, as television has its colours.
                                boxed(to, b"vpcC", |to| to.extend([1, 0, 0, 0, 0, 41, 0x82, 2, 2, 2, 0, 0]));
                            });
                        });
                        boxed(to, b"stts", |to| {
                            words(to, [0, runs.len() as u32]);
                            words(to, runs.iter().flat_map(|(n, of)| [*n, *of]));
                        });
                        boxed(to, b"stss", |to| words(to, [0, whole.len() as u32].into_iter().chain(whole)));
                        boxed(to, b"stsc", |to| words(to, [0, 1, 1, count, 1]));
                        boxed(to, b"stsz", |to| {
                            words(to, [0, 0, count].into_iter().chain(frames.iter().map(|(_, f, _)| f.len() as u32)));
                        });
                        boxed(to, b"stco", |to| {
                            words(to, [0, 1, 0]);
                            place = to.len() - 4;
                        });
                    });
                });
            });
        });
    });
    let first = to.len() as u32 + 8;
    to[place..place + 4].copy_from_slice(&first.to_be_bytes());
    boxed(&mut to, b"mdat", |to| frames.iter().for_each(|(_, frame, _)| to.extend(*frame)));
    Some(to)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    fn el(name: &[u8], inner: &[u8]) -> Vec<u8> {
        [name, &[0x10 | (inner.len() >> 24) as u8], &(inner.len() as u32).to_be_bytes()[1..], inner].concat()
    }

    fn block(track: u8, at: i16, flags: u8, frame: &[u8]) -> Vec<u8> {
        el(&[0xA3], &[&[0x80 | track], &at.to_be_bytes()[..], &[flags], frame].concat())
    }

    /// Four pictures in two clusters, among them a block of another track, and a first one that needs one before it.
    pub fn webm(codec: &[u8], open: bool) -> Vec<u8> {
        let video = el(&[0xE0], &[el(&[0xB0], &[3, 0xC0]), el(&[0xBA], &[2, 0x58])].concat());
        let track = el(&[0xAE], &[el(&[0xD7], &[1]), el(&[0x86], codec), video].concat());
        let one = [el(&[0xE7], &[0]), block(1, 0, 0, &[0x86]), block(1, 40, 0x80, &[0x82, 1, 2]), block(2, 50, 0x80, &[9]), block(1, 140, 0, &[0x86, 3])];
        let group = el(&[0xA0], &[el(&[0xA1], &[0x81, 0, 0, 0, 0x86, 4, 5]), el(&[0xFB], &[0xFF])].concat());
        let two = [el(&[0xE7], &[0xFA]), group, block(1, 100, 0x80, &[0x82, 6])];
        let cluster = |inner: Vec<u8>| {
            let name = CLUSTER.to_be_bytes();
            if open { [&name[..], &[0xFF], &inner].concat() } else { el(&name, &inner) }
        };
        let info = el(&[0x15, 0x49, 0xA9, 0x66], &el(&[0x2A, 0xD7, 0xB1], &[0x0F, 0x42, 0x40]));
        let segment = [info, el(&TRACKS.to_be_bytes(), &track), cluster(one.concat()), cluster(two.concat())].concat();
        [el(&[0x1A, 0x45, 0xDF, 0xA3], &[]), el(&SEGMENT.to_be_bytes(), &segment)].concat()
    }

    fn inner<'a>(of: &'a [u8], path: &[&[u8; 4]]) -> &'a [u8] {
        let Some((first, path)) = path.split_first() else { return of };
        let mut rest = of;
        while !rest.is_empty() {
            let long = u32::from_be_bytes(rest[..4].try_into().unwrap()) as usize;
            if rest[4..8] == first[..] {
                return inner(&rest[8..long], path);
            }
            rest = &rest[long..];
        }
        panic!("no {:?}", str::from_utf8(*first));
    }

    fn numbers(of: &[u8]) -> Vec<u32> {
        of.as_chunks().0.iter().map(|n| u32::from_be_bytes(*n)).collect()
    }

    #[test]
    fn its_pictures_come_through_as_they_are_with_their_times() {
        for open in [false, true] {
            let mp4 = repack(&webm(b"V_VP9", open)).expect("an MP4");
            let table = inner(&mp4, &[b"moov", b"trak", b"mdia", b"minf", b"stbl"]);
            // At 40, 140, 250 and 350 ms; the first and the last stand by themselves.
            assert_eq!(numbers(inner(table, &[b"stts"])), [0, 3, 1, 100, 1, 110, 2, 100]);
            assert_eq!(numbers(inner(table, &[b"stss"])), [0, 2, 1, 4]);
            assert_eq!(numbers(inner(table, &[b"stsz"])), [0, 0, 4, 3, 2, 3, 2]);
            let at = numbers(inner(table, &[b"stco"]))[2] as usize;
            assert_eq!(mp4[at..], [0x82, 1, 2, 0x86, 3, 0x86, 4, 5, 0x82, 6]);
            assert_eq!(numbers(inner(&mp4, &[b"moov", b"mvhd"]))[4], 410);
        }
    }

    #[test]
    fn what_is_no_such_video_is_none_and_breaks_nothing() {
        let good = webm(b"V_VP9", false);
        assert!(repack(b"").is_none() && repack(&webm(b"V_VP8", false)).is_none());
        // Cut short anywhere, or a byte of it wrong.
        for i in 0..good.len() {
            repack(&good[..i]);
            for wrong in [0, 0x01, 0x7F, 0xFF] {
                let mut bad = good.clone();
                bad[i] = wrong;
                repack(&bad);
            }
        }
    }
}
