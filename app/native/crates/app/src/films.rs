//! A recording's film is VP9, which a Mac plays only for a program that asked for the decoder once.
#![allow(unsafe_code)]

/// `kCMVideoCodecType_VP9`.
const VP9: u32 = u32::from_be_bytes(*b"vp09");

#[link(name = "VideoToolbox", kind = "framework")]
unsafe extern "C" {
    /// Since macOS 11.
    fn VTRegisterSupplementalVideoDecoderIfAvailable(codec: u32);
}

pub fn prepare() {
    // SAFETY: takes a plain number, and does nothing where the Mac has no such decoder.
    unsafe { VTRegisterSupplementalVideoDecoderIfAvailable(VP9) }
}
