//! Small allocation-light hex, SHA-256, and JS string-ordering helpers.

use std::cmp::Ordering;

use sha2::{Digest, Sha256};

const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";

/// Encode 32 bytes as a 64-char lowercase hex string.
pub fn encode_hex_32(bytes: &[u8; 32]) -> String {
    let mut out = String::with_capacity(64);
    for &b in bytes {
        out.push(HEX_LOWER[(b >> 4) as usize] as char);
        out.push(HEX_LOWER[(b & 0x0f) as usize] as char);
    }
    out
}

/// Compute lowercase SHA-256 hex digest of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest: [u8; 32] = Sha256::digest(bytes).into();
    encode_hex_32(&digest)
}

/// Decode a strict 64-char lowercase hex string into 32 bytes.
pub fn decode_hex_32_lower(s: &str) -> Option<[u8; 32]> {
    let raw = s.as_bytes();
    if raw.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    let (pairs, _) = raw.as_chunks::<2>();
    for (slot, pair) in out.iter_mut().zip(pairs) {
        let hi = hex_nibble_lower(pair[0])?;
        let lo = hex_nibble_lower(pair[1])?;
        *slot = (hi << 4) | lo;
    }
    Some(out)
}

/// Check whether `s` is a strict 64-char lowercase hex string.
pub fn is_sha256_hex_lower(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[inline]
fn hex_nibble_lower(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    }
}

/// Compare two strings in JavaScript UTF-16 code-unit order (`a < b ? -1 : a > b ? 1 : 0`).
pub fn cmp_js_str(a: &str, b: &str) -> Ordering {
    if a.is_ascii() && b.is_ascii() {
        return a.as_bytes().cmp(b.as_bytes());
    }
    a.encode_utf16().cmp(b.encode_utf16())
}
