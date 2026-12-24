//! `crypto_box_seal`: a one-time X25519 key, the nonce BLAKE2b-24(its public half ‖ the recipient's), and
//! XSalsa20-Poly1305 under HSalsa20 of the shared secret. The box is `public (32) ‖ tag (16) ‖ ciphertext`.

use ring::agreement::{EphemeralPrivateKey, UnparsedPublicKey, X25519, agree_ephemeral};
use ring::rand::SystemRandom;

use super::wipe;

/// What sealing adds to the plaintext.
pub const OVERHEAD: usize = 48;

#[derive(Debug, PartialEq, Eq)]
pub enum Failed {
    /// Nothing can be sealed to this key: every shared secret with it is zero.
    Key,
    Random,
}

pub fn seal(recipient: &[u8; 32], plain: &[u8]) -> Result<Vec<u8>, Failed> {
    let own =
        EphemeralPrivateKey::generate(&X25519, &SystemRandom::new()).map_err(|_| Failed::Random)?;
    let public = own.compute_public_key().map_err(|_| Failed::Random)?;
    let mut key = agree_ephemeral(own, &UnparsedPublicKey::new(&X25519, recipient), |shared| {
        let mut k = [0; 32];
        k.copy_from_slice(shared);
        let key = hsalsa20(&k, &[0; 16]);
        wipe(&mut k);
        key
    })
    .map_err(|_| Failed::Key)?;

    let mut both = [0; 64];
    both[..32].copy_from_slice(public.as_ref());
    both[32..].copy_from_slice(recipient);
    let nonce = blake2b_24(&both);

    // The full size at once: a buffer that grows would leave copies of the plaintext behind.
    let mut out = Vec::with_capacity(OVERHEAD + plain.len());
    out.extend_from_slice(public.as_ref());
    out.extend_from_slice(&[0; 16]);
    out.extend_from_slice(plain);
    let (head, cipher) = out.split_at_mut(OVERHEAD);
    let mut once = xsalsa20(&key, &nonce, cipher);
    head[32..].copy_from_slice(&poly1305(&once, cipher));
    wipe(&mut once);
    wipe(&mut key);
    Ok(out)
}

fn word(bytes: &[u8], i: usize) -> u32 {
    u32::from_le_bytes([bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]])
}

/// Salsa20's input: the key, and 16 bytes of nonce, or nonce and counter.
fn block(key: &[u8; 32], input: &[u8; 16]) -> [u32; 16] {
    let mut s = [0; 16];
    for (i, c) in [0x6170_7865, 0x3320_646e, 0x7962_2d32, 0x6b20_6574]
        .into_iter()
        .enumerate()
    {
        s[5 * i] = c;
    }
    for i in 0..4 {
        s[1 + i] = word(key, 4 * i);
        s[11 + i] = word(key, 16 + 4 * i);
        s[6 + i] = word(input, 4 * i);
    }
    s
}

/// Salsa20's 20 rounds, without adding the input back.
fn rounds(input: &[u32; 16]) -> [u32; 16] {
    let mut x = *input;
    let mut quarter = |a: usize, b: usize, c: usize, d: usize| {
        x[b] ^= x[a].wrapping_add(x[d]).rotate_left(7);
        x[c] ^= x[b].wrapping_add(x[a]).rotate_left(9);
        x[d] ^= x[c].wrapping_add(x[b]).rotate_left(13);
        x[a] ^= x[d].wrapping_add(x[c]).rotate_left(18);
    };
    for _ in 0..10 {
        quarter(0, 4, 8, 12);
        quarter(5, 9, 13, 1);
        quarter(10, 14, 2, 6);
        quarter(15, 3, 7, 11);
        quarter(0, 1, 2, 3);
        quarter(5, 6, 7, 4);
        quarter(10, 11, 8, 9);
        quarter(15, 12, 13, 14);
    }
    x
}

pub(super) fn hsalsa20(key: &[u8; 32], input: &[u8; 16]) -> [u8; 32] {
    let x = rounds(&block(key, input));
    let mut out = [0; 32];
    for (to, i) in out
        .as_chunks_mut::<4>()
        .0
        .iter_mut()
        .zip([0, 5, 10, 15, 6, 7, 8, 9])
    {
        to.copy_from_slice(&x[i].to_le_bytes());
    }
    out
}

/// XORs `data` with the keystream from its byte 32 on. Its first 32 bytes, the Poly1305 key, are the answer.
pub(super) fn xsalsa20(key: &[u8; 32], nonce: &[u8; 24], data: &mut [u8]) -> [u8; 32] {
    let mut head = [0; 16];
    head.copy_from_slice(&nonce[..16]);
    let mut sub = hsalsa20(key, &head);
    let mut s = block(&sub, &[0; 16]);
    wipe(&mut sub);
    s[6] = word(nonce, 16);
    s[7] = word(nonce, 20);

    let mut once = [0; 32];
    let mut stream = [0; 64];
    let mut next = |counter: u64, stream: &mut [u8; 64]| {
        s[8] = counter as u32;
        s[9] = (counter >> 32) as u32;
        let x = rounds(&s);
        for ((to, x), s) in stream.as_chunks_mut::<4>().0.iter_mut().zip(x).zip(s) {
            to.copy_from_slice(&x.wrapping_add(s).to_le_bytes());
        }
    };
    next(0, &mut stream);
    once.copy_from_slice(&stream[..32]);
    let (first, rest) = data.split_at_mut(data.len().min(32));
    first
        .iter_mut()
        .zip(&stream[32..])
        .for_each(|(d, k)| *d ^= k);
    for (counter, chunk) in (1..).zip(rest.chunks_mut(64)) {
        next(counter, &mut stream);
        chunk.iter_mut().zip(&stream).for_each(|(d, k)| *d ^= k);
    }
    wipe(&mut stream);
    once
}

/// Poly1305 on 26-bit limbs.
pub(super) fn poly1305(key: &[u8; 32], message: &[u8]) -> [u8; 16] {
    const LIMB: u64 = (1 << 26) - 1;
    let limbs = |b: &[u8], high: u64| {
        let at = |i: usize, shift: u32| u64::from(word(b, i)) >> shift;
        [
            at(0, 0) & LIMB,
            at(3, 2) & LIMB,
            at(6, 4) & LIMB,
            at(9, 6) & LIMB,
            at(12, 8) | high << 24,
        ]
    };
    let mut clamped = [0; 16];
    clamped.copy_from_slice(&key[..16]);
    for i in [3, 7, 11, 15] {
        clamped[i] &= 15;
    }
    for i in [4, 8, 12] {
        clamped[i] &= 252;
    }
    let r = limbs(&clamped, 0);

    let mut h = [0u64; 5];
    for chunk in message.chunks(16) {
        let mut b = [0; 16];
        b[..chunk.len()].copy_from_slice(chunk);
        let m = if chunk.len() == 16 {
            limbs(&b, 1)
        } else {
            b[chunk.len()] = 1;
            limbs(&b, 0)
        };
        for i in 0..5 {
            h[i] += m[i];
        }
        // h × r, where 2^130 is 5.
        let mut d = [0u64; 5];
        for (i, h) in h.into_iter().enumerate() {
            for (j, r) in r.into_iter().enumerate() {
                d[(i + j) % 5] += h * r * if i + j < 5 { 1 } else { 5 };
            }
        }
        let mut carry = 0;
        for i in 0..5 {
            d[i] += carry;
            carry = d[i] >> 26;
            h[i] = d[i] & LIMB;
        }
        h[0] += carry * 5;
        h[1] += h[0] >> 26;
        h[0] &= LIMB;
    }

    // Carry through, then take p away once if h ≥ p, without branching on it.
    for i in [1, 2, 3, 4, 0] {
        let carry = h[i] >> 26;
        h[i] &= LIMB;
        h[(i + 1) % 5] += if i == 4 { carry * 5 } else { carry };
    }
    h[1] += h[0] >> 26;
    h[0] &= LIMB;
    let mut g = [0; 5];
    let mut carry = 5;
    for i in 0..5 {
        g[i] = h[i] + carry;
        carry = g[i] >> 26;
        g[i] &= LIMB;
    }
    let reduce = 0u64.wrapping_sub(carry);
    let mut sum = 0u128;
    for i in 0..5 {
        let limb = h[i] & !reduce | g[i] & reduce;
        // The last limb's top two bits are past 2^128 and fall off.
        sum = sum.wrapping_add(u128::from(limb) << (26 * i));
    }
    let mut pad = [0; 16];
    pad.copy_from_slice(&key[16..]);
    sum.wrapping_add(u128::from_le_bytes(pad)).to_le_bytes()
}

/// BLAKE2b with a 24-byte digest, of the one 64-byte input a sealed box has.
pub(super) fn blake2b_24(input: &[u8; 64]) -> [u8; 24] {
    const IV: [u64; 8] = [
        0x6a09_e667_f3bc_c908,
        0xbb67_ae85_84ca_a73b,
        0x3c6e_f372_fe94_f82b,
        0xa54f_f53a_5f1d_36f1,
        0x510e_527f_ade6_82d1,
        0x9b05_688c_2b3e_6c1f,
        0x1f83_d9ab_fb41_bd6b,
        0x5be0_cd19_137e_2179,
    ];
    const ORDER: [[usize; 16]; 10] = [
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
        [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
        [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
        [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
        [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
        [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
        [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
        [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
        [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
    ];
    let mut m = [0u64; 16];
    for (m, b) in m.iter_mut().zip(input.as_chunks::<8>().0) {
        *m = u64::from_le_bytes(*b);
    }
    let mut h = IV;
    h[0] ^= 0x0101_0000 ^ 24;
    let mut v = [0; 16];
    v[..8].copy_from_slice(&h);
    v[8..].copy_from_slice(&IV);
    v[12] ^= 64;
    v[14] = !v[14];
    for round in 0..12 {
        let order = ORDER[round % 10];
        let mut mix = |i: usize, a: usize, b: usize, c: usize, d: usize| {
            v[a] = v[a].wrapping_add(v[b]).wrapping_add(m[order[2 * i]]);
            v[d] = (v[d] ^ v[a]).rotate_right(32);
            v[c] = v[c].wrapping_add(v[d]);
            v[b] = (v[b] ^ v[c]).rotate_right(24);
            v[a] = v[a].wrapping_add(v[b]).wrapping_add(m[order[2 * i + 1]]);
            v[d] = (v[d] ^ v[a]).rotate_right(16);
            v[c] = v[c].wrapping_add(v[d]);
            v[b] = (v[b] ^ v[c]).rotate_right(63);
        };
        for i in 0..4 {
            mix(i, i, 4 + i, 8 + i, 12 + i);
        }
        for i in 0..4 {
            mix(4 + i, i, 4 + (i + 1) % 4, 8 + (i + 2) % 4, 12 + (i + 3) % 4);
        }
    }
    let mut out = [0; 24];
    for (i, to) in out.as_chunks_mut::<8>().0.iter_mut().enumerate() {
        to.copy_from_slice(&(h[i] ^ v[i] ^ v[i + 8]).to_le_bytes());
    }
    out
}
