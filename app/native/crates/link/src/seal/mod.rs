//! Seals what a person types to the one machine that may read it: libsodium's `crypto_box_seal`, as the Electron app
//! makes it (app/desktop/src/main/secret.ts) and a machine opens it (fleetd/src/shared/sealed_box_core.ts). The hub
//! only ever passes the sealed box on.
//!
//! X25519 is `ring`'s; the box itself is in `sealed_box.rs`, since `ring` has none of its parts.

pub mod open;
mod sealed_box;
#[cfg(test)]
pub(crate) mod tests;

use std::fmt;
use std::hint::black_box;

use crate::b64;

/// The most a machine takes in one secret (`SECRET_MAX_BYTES`).
pub const MAX_BYTES: usize = 65_536;

/// Words a person typed that nobody may see again. It is never stored, copied or printed, and is overwritten when
/// dropped, so no log or crash record can hold it.
#[derive(Clone)]
pub struct Secret(Vec<u8>);

impl Secret {
    /// Copies the words; the caller still owns, and wipes, its own.
    pub fn new(words: &str) -> Self {
        Self(words.as_bytes().to_vec())
    }

    pub(crate) fn bytes(&self) -> &[u8] {
        &self.0
    }

    /// The words, for the one place that sends them, or shows them once the person has said yes.
    pub fn words(&self) -> &str {
        std::str::from_utf8(&self.0).unwrap_or_default()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

/// Takes the text itself: no copy of it stays behind.
impl From<String> for Secret {
    fn from(words: String) -> Self {
        Self(words.into_bytes())
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(…)")
    }
}

impl Drop for Secret {
    fn drop(&mut self) {
        wipe(&mut self.0);
    }
}

/// Overwrites `bytes`; `black_box` keeps the compiler from seeing that nobody reads them again.
pub(crate) fn wipe(bytes: &mut [u8]) {
    bytes.fill(0);
    black_box(bytes);
}

/// Why a value wasn't sealed: what happened and what helps, in words to show.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Refused {
    pub message: &'static str,
    pub fix: &'static str,
}

pub(crate) const EMPTY: Refused = Refused {
    message: "The secret is empty.",
    fix: "Type or paste the value, then send it.",
};
const TOO_LONG: Refused = Refused {
    message: "The secret is over 65536 bytes.",
    fix: "Send a shorter value, or put a file on the machine and send its path.",
};
const BAD_KEY: Refused = Refused {
    message: "That machine's encryption key isn't valid.",
    fix: "Restart fleetd on that machine so it sends its key again.",
};
const NO_RANDOM: Refused = Refused {
    message: "This computer gave no random numbers to seal the secret with.",
    fix: "Try again.",
};

/// Standard base64 of `value`, sealed to `box_pub_key` (a machine's `boxPubKey`: standard base64 of 32 bytes).
pub fn seal(box_pub_key: &str, value: &Secret) -> Result<String, Refused> {
    if value.is_empty() {
        return Err(EMPTY);
    }
    if value.0.len() > MAX_BYTES {
        return Err(TOO_LONG);
    }
    let text = box_pub_key.trim();
    // One text per key, as the hub writes it.
    let key = b64::decode(text).filter(|k| b64::standard(k) == text);
    let key: [u8; 32] = key.and_then(|k| k.try_into().ok()).ok_or(BAD_KEY)?;
    let sealed = sealed_box::seal(&key, &value.0).map_err(|e| match e {
        sealed_box::Failed::Key => BAD_KEY,
        sealed_box::Failed::Random => NO_RANDOM,
    })?;
    Ok(b64::standard(&sealed))
}
