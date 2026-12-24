//! Checked against the `crypto_box` crate, which made the Electron app's own test box and opens as machines do.

use crypto_box::SecretKey;

use super::*;

/// app/desktop/src/main/secret.rust-seal.json: a key pair made for tests, and a box sealed to it.
const KEYS: &str = include_str!("../../../../../desktop/src/main/secret.rust-seal.json");

fn known(name: &str) -> &'static str {
    let from = KEYS.split_once(&format!("\"{name}\": \"")).unwrap().1;
    from.split_once('"').unwrap().0
}

fn machine() -> SecretKey {
    let bytes: [u8; 32] = b64::decode(known("secretKey")).unwrap().try_into().unwrap();
    SecretKey::from(bytes)
}

/// What that machine reads in a box, for the areas' tests that seal to its key.
pub(crate) fn opened(sealed: &str) -> Vec<u8> {
    machine().unseal(&b64::decode(sealed).unwrap()).unwrap()
}

#[test]
fn the_machine_opens_what_the_app_seals() {
    let sealed = seal(known("publicKey"), &Secret::new(known("message"))).unwrap();
    assert_eq!(
        sealed.len(),
        known("sealed").len(),
        "the same shape as the Electron app's"
    );
    let plain = machine().unseal(&b64::decode(&sealed).unwrap()).unwrap();
    assert_eq!(plain, known("message").as_bytes());
}

#[test]
fn every_length_around_a_block_opens() {
    let key = machine();
    let lengths = (1..200).chain([1023, 1024, 1025, MAX_BYTES - 1, MAX_BYTES]);
    for n in lengths {
        let words: String = (0..n)
            .map(|i| char::from(b'!' + (i * 7 % 90) as u8))
            .collect();
        let sealed = seal(known("publicKey"), &Secret::new(&words)).unwrap();
        let plain = key.unseal(&b64::decode(&sealed).unwrap()).unwrap();
        assert!(plain == words.as_bytes(), "{n} bytes");
    }
}

/// Random keys reach the carries a fixed one may not.
#[test]
fn many_machines_open_theirs() {
    let zeros = "\0".repeat(48);
    let ones = "\u{7f}".repeat(333);
    for i in 0u32..2_000 {
        let mut bytes = [0; 32];
        ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut bytes).unwrap();
        let key = SecretKey::from(bytes);
        let public = b64::standard(key.public_key().as_bytes());
        let words = if i.is_multiple_of(2) { &zeros } else { &ones };
        let sealed = b64::decode(&seal(&public, &Secret::new(words)).unwrap()).unwrap();
        assert_eq!(key.unseal(&sealed).unwrap(), words.as_bytes());
    }
}

#[test]
fn sealing_twice_gives_two_boxes() {
    let value = Secret::new("one value");
    assert_ne!(
        seal(known("publicKey"), &value),
        seal(known("publicKey"), &value)
    );
}

#[test]
fn refuses_what_a_machine_would() {
    let good = known("publicKey");
    assert_eq!(seal(good, &Secret::new("")), Err(EMPTY));
    assert_eq!(
        seal(good, &Secret::new(&"a".repeat(MAX_BYTES + 1))),
        Err(TOO_LONG)
    );
    let value = Secret::new("a");
    assert!(seal(&format!(" {good}\n"), &value).is_ok());
    let zero = b64::standard(&[0; 32]);
    let short = b64::standard(&[7; 31]);
    let unpadded = good.trim_end_matches('=');
    // 32 bytes again, with a low bit set that no encoder writes.
    let stray = good.replace("TA=", "TB=");
    for bad in ["", "not a key", &zero, &short, unpadded, &stray] {
        assert_eq!(seal(bad, &value), Err(BAD_KEY), "{bad:?}");
    }
}

#[test]
fn a_secret_prints_nothing_of_itself() {
    let value = Secret::new("hunter2");
    assert_eq!(
        format!("{value:?} {:?}", Some(&value)),
        "Secret(…) Some(Secret(…))"
    );
}
