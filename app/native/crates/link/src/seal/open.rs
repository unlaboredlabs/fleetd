//! Opens the one box the hub seals to this app: a one-time X25519 key made for a single answer, as the Electron app
//! makes it (app/desktop/src/main/vault.ts `openFields`). `ring` neither shows nor copies its secret half; opening
//! uses the key up.

use std::fmt;

use ring::agreement::{EphemeralPrivateKey, UnparsedPublicKey, X25519, agree_ephemeral};
use ring::rand::SystemRandom;

use super::sealed_box::{OVERHEAD, blake2b_24, hsalsa20, poly1305, xsalsa20};
use super::{NO_RANDOM, Refused, Secret, wipe};
use crate::b64;

/// The key of one answer.
pub struct Once {
    own: EphemeralPrivateKey,
    public: [u8; 32],
}

impl fmt::Debug for Once {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Once(…)")
    }
}

impl Once {
    pub fn new() -> Result<Self, Refused> {
        let own = EphemeralPrivateKey::generate(&X25519, &SystemRandom::new());
        let own = own.map_err(|_| NO_RANDOM)?;
        let half = own.compute_public_key().map_err(|_| NO_RANDOM)?;
        let public = half.as_ref().try_into().map_err(|_| NO_RANDOM)?;
        Ok(Self { own, public })
    }

    /// Its public half, for the hub to seal to: standard base64.
    pub fn public(&self) -> String {
        b64::standard(&self.public)
    }

    /// What `sealed` holds (standard base64 of `crypto_box_seal`): nothing unless it is whole, unchanged and for this
    /// key.
    pub fn open(self, sealed: &str) -> Option<Secret> {
        let sealed = b64::decode(sealed)?;
        let (head, cipher) = sealed.split_at_checked(OVERHEAD)?;
        let (sender, tag) = head.split_at(32);
        let theirs = UnparsedPublicKey::new(&X25519, sender);
        let mut key = agree_ephemeral(self.own, &theirs, |shared| {
            let mut k = [0; 32];
            k.copy_from_slice(shared);
            let key = hsalsa20(&k, &[0; 16]);
            wipe(&mut k);
            key
        })
        .ok()?;
        let mut both = [0; 64];
        both[..32].copy_from_slice(sender);
        both[32..].copy_from_slice(&self.public);

        // Poly1305's key comes off the front of the stream alone, so the tag is checked before anything is opened.
        let nonce = blake2b_24(&both);
        let mut once = xsalsa20(&key, &nonce, &mut []);
        let made = poly1305(&once, cipher);
        wipe(&mut once);
        let differs = made.iter().zip(tag).fold(0, |all, (a, b)| all | (a ^ b));
        let plain = (std::hint::black_box(differs) == 0).then(|| {
            let mut plain = cipher.to_vec();
            wipe(&mut xsalsa20(&key, &nonce, &mut plain));
            Secret(plain)
        });
        wipe(&mut key);
        plain
    }
}

#[cfg(test)]
mod tests {
    use crypto_box::PublicKey;
    use crypto_box::aead::OsRng;

    use super::*;

    /// A box as the hub makes it (libsodium's `crypto_box_seal`), to the key as it was sent.
    fn sealed(to: &Once, plain: &[u8]) -> Vec<u8> {
        let key: [u8; 32] = b64::decode(&to.public()).unwrap().try_into().unwrap();
        PublicKey::from(key).seal(&mut OsRng, plain).unwrap()
    }

    #[test]
    fn opens_what_the_hub_seals_to_it() {
        for n in (0..200).chain([1023, 1024, 1025, 70_000]) {
            let words: Vec<u8> = (0..n).map(|i| b'!' + (i * 7 % 90) as u8).collect();
            let once = Once::new().unwrap();
            let text = b64::standard(&sealed(&once, &words));
            assert!(once.open(&text).unwrap().bytes() == words, "{n} bytes");
        }
    }

    #[test]
    fn opens_nothing_that_was_changed_or_is_for_another() {
        let words =
            b"made-up words of more than one block, to be sure that every part of it counts";
        for at in [0, 31, 32, 47, 48, 90] {
            let once = Once::new().unwrap();
            let mut changed = sealed(&once, words);
            changed[at] ^= 1;
            assert!(once.open(&b64::standard(&changed)).is_none(), "byte {at}");
        }
        let (once, other) = (Once::new().unwrap(), Once::new().unwrap());
        assert!(other.open(&b64::standard(&sealed(&once, words))).is_none());
        let short = b64::standard(&sealed(&once, words)[..47]);
        assert!(once.open(&short).is_none());
        for bad in ["", "not a box"] {
            assert!(Once::new().unwrap().open(bad).is_none());
        }
    }

    #[test]
    fn a_key_is_new_each_time_and_prints_nothing_of_itself() {
        let (a, b) = (Once::new().unwrap(), Once::new().unwrap());
        assert_ne!(a.public(), b.public());
        assert_eq!(format!("{a:?}"), "Once(…)");
    }
}
