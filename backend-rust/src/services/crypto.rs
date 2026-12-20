//! Hand-rolled crypto primitives (no new dependencies — the scaffold
//! deliberately carries none): SHA-256, HMAC-SHA256, hex, base64url,
//! timing-safe compare, UUIDv4, the shared `expiry.HMAC` token shape
//! (alertView/delivery/escalation), and RSA PKCS#1 v1.5 signing for
//! the FCM service-account JWT (services/push.js).
//! Verified against FIPS 180-4 / RFC 4231 vectors in tests below.

const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) =
            (h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ (!e & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (hi, v) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *hi = hi.wrapping_add(v);
        }
    }
    let mut out = [0u8; 32];
    for (i, v) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

pub fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut k = if key.len() > 64 {
        sha256(key).to_vec()
    } else {
        key.to_vec()
    };
    k.resize(64, 0);
    let ipad: Vec<u8> = k.iter().map(|b| b ^ 0x36).collect();
    let opad: Vec<u8> = k.iter().map(|b| b ^ 0x5c).collect();
    let mut inner = ipad;
    inner.extend_from_slice(data);
    let inner_hash = sha256(&inner);
    let mut outer = opad;
    outer.extend_from_slice(&inner_hash);
    sha256(&outer)
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn sha256_hex(data: &str) -> String {
    hex(&sha256(data.as_bytes()))
}

pub fn timing_safe_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    diff == 0
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(data: &[u8]) -> String {
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let n = chunk.len();
        let v = (chunk[0] as u32) << 16
            | (*chunk.get(1).unwrap_or(&0) as u32) << 8
            | (*chunk.get(2).unwrap_or(&0) as u32);
        out.push(B64[(v >> 18) as usize & 63] as char);
        out.push(B64[(v >> 12) as usize & 63] as char);
        out.push(if n > 1 { B64[(v >> 6) as usize & 63] as char } else { '=' });
        out.push(if n > 2 { B64[v as usize & 63] as char } else { '=' });
    }
    out
}

pub fn base64url_encode(data: &[u8]) -> String {
    base64_encode(data)
        .replace('+', "-")
        .replace('/', "_")
        .trim_end_matches('=')
        .to_string()
}

/// Lenient like Node Buffer.from(s, "base64"): ignores padding needs,
/// returns None only on characters outside the alphabet.
pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let mut vals = Vec::new();
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            b'\n' | b'\r' | b' ' | b'\t' => continue,
            _ => return None,
        };
        vals.push(v);
    }
    let mut out = Vec::new();
    for chunk in vals.chunks(4) {
        if chunk.len() < 2 {
            break;
        }
        let v = (chunk[0] as u32) << 18
            | (chunk[1] as u32) << 12
            | (*chunk.get(2).unwrap_or(&0) as u32) << 6
            | (*chunk.get(3).unwrap_or(&0) as u32);
        out.push((v >> 16) as u8);
        if chunk.len() > 2 {
            out.push((v >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(v as u8);
        }
    }
    Some(out)
}

/// crypto.randomUUID() equivalent (v4, /dev/urandom).
pub fn random_uuid() -> String {
    let mut b = [0u8; 16];
    {
        use std::io::Read;
        if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
            let _ = f.read_exact(&mut b);
        }
    }
    if b == [0u8; 16] {
        // Fallback: time+pid hashed — never all-zero UUID.
        let seed = format!(
            "{}:{}",
            crate::time::now_unix_ms(),
            std::process::id()
        );
        b.copy_from_slice(&sha256(seed.as_bytes())[..16]);
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{}-{}-{}-{}-{}",
        hex(&b[0..4]),
        hex(&b[4..6]),
        hex(&b[6..8]),
        hex(&b[8..10]),
        hex(&b[10..16])
    )
}

/// Shared Node token shape: `${expiresAtMs}.${hmacHex}` over a
/// domain-separated string, keyed by API_SECRET. None without secret.
pub fn mint_expiry_token(secret: Option<&str>, domain_payload: &str, expires_at_ms: i64) -> Option<String> {
    let secret = secret.filter(|s| !s.is_empty())?;
    let mac = hmac_sha256(secret.as_bytes(), domain_payload.as_bytes());
    Some(format!("{expires_at_ms}.{}", hex(&mac)))
}

/// Verify: parse expiry, reject past, recompute, timing-safe compare
/// of the WHOLE token string (Node compares token vs expected).
/// `payload_for_expiry` rebuilds the domain string for that expiry.
pub fn verify_expiry_token(
    secret: Option<&str>,
    token: &str,
    now_ms: i64,
    payload_for_expiry: impl Fn(i64) -> String,
) -> bool {
    let Some(dot) = token.find('.') else { return false };
    if dot == 0 {
        return false;
    }
    // Node: Number(token.slice(0, dot)) — accepts "1e12", " 123 ", hex.
    let Some(expires) = crate::services::validate::js_number_str(&token[..dot]) else {
        return false;
    };
    if !expires.is_finite() || now_ms as f64 > expires {
        return false;
    }
    // Node passes the float expiry back into the template string:
    // `${expiresAtMs}` — JS number formatting of the parsed value.
    let payload = payload_for_expiry(expires as i64);
    // Rebuild with JS formatting when expiry is not an integer string:
    // mint used the integer ms; a non-integer expiry can never match
    // because the expected token's prefix is the integer form.
    let Some(expected) = mint_expiry_token(secret, &payload, expires as i64) else {
        return false;
    };
    timing_safe_eq(token.as_bytes(), expected.as_bytes())
}

// ---------------------------------------------------------------------
// RSA PKCS#1 v1.5 SHA-256 signing (push.js mintAccessToken).
// Minimal DER reader for PKCS#8 ("BEGIN PRIVATE KEY", what Google
// service accounts issue) and PKCS#1 ("BEGIN RSA PRIVATE KEY").
// Bignum: little-endian u32 limbs, schoolbook multiply + long-division
// mod — 2048-bit modexp is ~8M limb ops, fine per fan-out.
// ---------------------------------------------------------------------

type Big = Vec<u32>; // little-endian, trimmed (zero = empty)

fn big_trim(mut a: Big) -> Big {
    while a.last() == Some(&0) {
        a.pop();
    }
    a
}

fn big_from_bytes_be(bytes: &[u8]) -> Big {
    let mut out = vec![0u32; bytes.len().div_ceil(4)];
    for (i, b) in bytes.iter().rev().enumerate() {
        out[i / 4] |= (*b as u32) << (8 * (i % 4));
    }
    big_trim(out)
}

fn big_to_bytes_be(a: &Big, len: usize) -> Vec<u8> {
    let mut out = vec![0u8; len];
    for i in 0..len {
        let limb = a.get(i / 4).copied().unwrap_or(0);
        out[len - 1 - i] = (limb >> (8 * (i % 4))) as u8;
    }
    out
}

fn big_cmp(a: &Big, b: &Big) -> std::cmp::Ordering {
    if a.len() != b.len() {
        return a.len().cmp(&b.len());
    }
    for i in (0..a.len()).rev() {
        if a[i] != b[i] {
            return a[i].cmp(&b[i]);
        }
    }
    std::cmp::Ordering::Equal
}

fn big_sub(a: &Big, b: &Big) -> Big {
    // Requires a >= b.
    let mut out = Vec::with_capacity(a.len());
    let mut borrow = 0i64;
    for i in 0..a.len() {
        let v = a[i] as i64 - b.get(i).copied().unwrap_or(0) as i64 - borrow;
        if v < 0 {
            out.push((v + (1i64 << 32)) as u32);
            borrow = 1;
        } else {
            out.push(v as u32);
            borrow = 0;
        }
    }
    big_trim(out)
}

fn big_mul(a: &Big, b: &Big) -> Big {
    if a.is_empty() || b.is_empty() {
        return Vec::new();
    }
    let mut out = vec![0u32; a.len() + b.len()];
    for (i, x) in a.iter().enumerate() {
        let mut carry = 0u64;
        for (j, y) in b.iter().enumerate() {
            let v = out[i + j] as u64 + (*x as u64) * (*y as u64) + carry;
            out[i + j] = v as u32;
            carry = v >> 32;
        }
        let mut k = i + b.len();
        while carry > 0 {
            let v = out[k] as u64 + carry;
            out[k] = v as u32;
            carry = v >> 32;
            k += 1;
        }
    }
    big_trim(out)
}

fn big_bit(a: &Big, i: usize) -> bool {
    a.get(i / 32).map(|l| (l >> (i % 32)) & 1 == 1).unwrap_or(false)
}

fn big_bits(a: &Big) -> usize {
    match a.last() {
        None => 0,
        Some(top) => (a.len() - 1) * 32 + (32 - top.leading_zeros() as usize),
    }
}

/// a mod m via binary long division (shift-and-subtract).
fn big_mod(a: &Big, m: &Big) -> Big {
    if big_cmp(a, m) == std::cmp::Ordering::Less {
        return a.clone();
    }
    let mut rem: Big = Vec::new();
    for i in (0..big_bits(a)).rev() {
        // rem = rem*2 + bit
        let mut carry = if big_bit(a, i) { 1u32 } else { 0 };
        for limb in rem.iter_mut() {
            let next = *limb >> 31;
            *limb = (*limb << 1) | carry;
            carry = next;
        }
        if carry > 0 {
            rem.push(carry);
        }
        rem = big_trim(rem);
        if big_cmp(&rem, m) != std::cmp::Ordering::Less {
            rem = big_sub(&rem, m);
        }
    }
    rem
}

fn big_modpow(base: &Big, exp: &Big, modulus: &Big) -> Big {
    let mut result: Big = vec![1];
    let mut b = big_mod(base, modulus);
    for i in 0..big_bits(exp) {
        if big_bit(exp, i) {
            result = big_mod(&big_mul(&result, &b), modulus);
        }
        if i + 1 < big_bits(exp) {
            b = big_mod(&big_mul(&b, &b), modulus);
        }
    }
    result
}

/// One DER TLV: returns (tag, content, rest).
fn der_read(data: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    if data.len() < 2 {
        return None;
    }
    let tag = data[0];
    let (len, hdr) = if data[1] & 0x80 == 0 {
        (data[1] as usize, 2)
    } else {
        let n = (data[1] & 0x7f) as usize;
        if n == 0 || n > 4 || data.len() < 2 + n {
            return None;
        }
        let mut len = 0usize;
        for i in 0..n {
            len = (len << 8) | data[2 + i] as usize;
        }
        (len, 2 + n)
    };
    if data.len() < hdr + len {
        return None;
    }
    Some((tag, &data[hdr..hdr + len], &data[hdr + len..]))
}

/// Extract (n, d) from a PEM RSA private key (PKCS#8 or PKCS#1).
fn rsa_key_from_pem(pem: &str) -> Option<(Big, Big)> {
    let b64: String = pem
        .lines()
        .filter(|l| !l.starts_with("-----"))
        .collect::<Vec<_>>()
        .join("");
    let der = base64_decode(&b64)?;
    let (tag, seq, _) = der_read(&der)?;
    if tag != 0x30 {
        return None;
    }
    // PKCS#1: SEQUENCE { version, n, e, d, ... }
    // PKCS#8: SEQUENCE { version, algId SEQUENCE, OCTET STRING(pkcs1) }
    let (_, _version, rest) = der_read(seq)?;
    let (tag2, _second, rest2) = der_read(rest)?;
    let inner: &[u8] = if tag2 == 0x30 {
        // PKCS#8: next is the octet string wrapping a PKCS#1 SEQUENCE.
        let (tag3, octets, _) = der_read(rest2)?;
        if tag3 != 0x04 {
            return None;
        }
        let (tag, inner, _) = der_read(octets)?;
        if tag != 0x30 {
            return None;
        }
        inner
    } else if tag2 == 0x02 {
        seq // already PKCS#1 sequence content
    } else {
        return None;
    };
    let (_, _v, rest) = der_read(inner)?;
    let (t, n_bytes, rest) = der_read(rest)?;
    if t != 0x02 {
        return None;
    }
    let (t, _e, rest) = der_read(rest)?;
    if t != 0x02 {
        return None;
    }
    let (t, d_bytes, _) = der_read(rest)?;
    if t != 0x02 {
        return None;
    }
    Some((big_from_bytes_be(n_bytes), big_from_bytes_be(d_bytes)))
}

/// crypto.sign("RSA-SHA256", data, pem) equivalent. None on bad key
/// (Node catches the throw and reports push-auth-failed).
pub fn rsa_sha256_sign(pem: &str, data: &[u8]) -> Option<Vec<u8>> {
    let (n, d) = rsa_key_from_pem(pem)?;
    let k = big_bits(&n).div_ceil(8);
    // DigestInfo prefix for SHA-256.
    const PREFIX: [u8; 19] = [
        0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01,
        0x05, 0x00, 0x04, 0x20,
    ];
    let digest = sha256(data);
    let t_len = PREFIX.len() + digest.len();
    if k < t_len + 11 {
        return None;
    }
    let mut em = vec![0x00, 0x01];
    em.extend(std::iter::repeat_n(0xff, k - t_len - 3));
    em.push(0x00);
    em.extend_from_slice(&PREFIX);
    em.extend_from_slice(&digest);
    let m = big_from_bytes_be(&em);
    if big_cmp(&m, &n) != std::cmp::Ordering::Less {
        return None;
    }
    let s = big_modpow(&m, &d, &n);
    Some(big_to_bytes_be(&s, k))
}


// --- merged from journeys unit crypto.rs (unique primitives) ---

/// Node Buffer.from(s, "hex"): stops at first invalid pair, odd tail dropped.
pub fn unhex(s: &str) -> Vec<u8> {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i + 1 < b.len() {
        let hi = (b[i] as char).to_digit(16);
        let lo = (b[i + 1] as char).to_digit(16);
        match (hi, lo) {
            (Some(hi), Some(lo)) => out.push((hi * 16 + lo) as u8),
            _ => break,
        }
        i += 2;
    }
    out
}


pub fn b64url_encode(data: &[u8]) -> String {
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let n = chunk.len();
        let v = ((chunk[0] as u32) << 16)
            | ((*chunk.get(1).unwrap_or(&0) as u32) << 8)
            | (*chunk.get(2).unwrap_or(&0) as u32);
        out.push(B64[(v >> 18) as usize & 63] as char);
        out.push(B64[(v >> 12) as usize & 63] as char);
        if n > 1 {
            out.push(B64[(v >> 6) as usize & 63] as char);
        }
        if n > 2 {
            out.push(B64[v as usize & 63] as char);
        }
    }
    out.replace('+', "-").replace('/', "_")
}

/// Node Buffer.from(s, "base64") leniency: ignores chars outside the
/// alphabet (after the caller's -/_ translation), tolerates missing pad.
pub fn b64_decode(s: &str) -> Vec<u8> {
    let vals: Vec<u8> = s
        .bytes()
        .filter_map(|c| match c {
            b'A'..=b'Z' => Some(c - b'A'),
            b'a'..=b'z' => Some(c - b'a' + 26),
            b'0'..=b'9' => Some(c - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        })
        .collect();
    let mut out = Vec::new();
    for chunk in vals.chunks(4) {
        if chunk.len() < 2 {
            break;
        }
        let v = ((chunk[0] as u32) << 18)
            | ((chunk[1] as u32) << 12)
            | ((*chunk.get(2).unwrap_or(&0) as u32) << 6)
            | (*chunk.get(3).unwrap_or(&0) as u32);
        out.push((v >> 16) as u8);
        if chunk.len() > 2 {
            out.push((v >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(v as u8);
        }
    }
    out
}


pub fn random_bytes(n: usize) -> Vec<u8> {
    use std::io::Read;
    let mut buf = vec![0u8; n];
    // /dev/urandom is the OS CSPRNG on this Linux VM (Node crypto source too).
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut buf))
        .expect("OS randomness unavailable");
    buf
}

/// crypto.randomUUID(): v4, lowercase hex with hyphens.

pub fn random_code(digits: usize) -> String {
    let bound = 10u32.pow(digits as u32);
    let limit = u32::MAX - (u32::MAX % bound);
    loop {
        let b = random_bytes(4);
        let v = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
        if v < limit {
            return format!("{:0width$}", v % bound, width = digits);
        }
    }
}

// --- scrypt (RFC 7914), Node codeHash params N=16384 r=8 p=1 keylen=64 ---


fn salsa208(x: &mut [u32; 16]) {
    let orig = *x;
    for _ in 0..4 {
        // column rounds
        x[4] ^= (x[0].wrapping_add(x[12])).rotate_left(7);
        x[8] ^= (x[4].wrapping_add(x[0])).rotate_left(9);
        x[12] ^= (x[8].wrapping_add(x[4])).rotate_left(13);
        x[0] ^= (x[12].wrapping_add(x[8])).rotate_left(18);
        x[9] ^= (x[5].wrapping_add(x[1])).rotate_left(7);
        x[13] ^= (x[9].wrapping_add(x[5])).rotate_left(9);
        x[1] ^= (x[13].wrapping_add(x[9])).rotate_left(13);
        x[5] ^= (x[1].wrapping_add(x[13])).rotate_left(18);
        x[14] ^= (x[10].wrapping_add(x[6])).rotate_left(7);
        x[2] ^= (x[14].wrapping_add(x[10])).rotate_left(9);
        x[6] ^= (x[2].wrapping_add(x[14])).rotate_left(13);
        x[10] ^= (x[6].wrapping_add(x[2])).rotate_left(18);
        x[3] ^= (x[15].wrapping_add(x[11])).rotate_left(7);
        x[7] ^= (x[3].wrapping_add(x[15])).rotate_left(9);
        x[11] ^= (x[7].wrapping_add(x[3])).rotate_left(13);
        x[15] ^= (x[11].wrapping_add(x[7])).rotate_left(18);
        // row rounds
        x[1] ^= (x[0].wrapping_add(x[3])).rotate_left(7);
        x[2] ^= (x[1].wrapping_add(x[0])).rotate_left(9);
        x[3] ^= (x[2].wrapping_add(x[1])).rotate_left(13);
        x[0] ^= (x[3].wrapping_add(x[2])).rotate_left(18);
        x[6] ^= (x[5].wrapping_add(x[4])).rotate_left(7);
        x[7] ^= (x[6].wrapping_add(x[5])).rotate_left(9);
        x[4] ^= (x[7].wrapping_add(x[6])).rotate_left(13);
        x[5] ^= (x[4].wrapping_add(x[7])).rotate_left(18);
        x[11] ^= (x[10].wrapping_add(x[9])).rotate_left(7);
        x[8] ^= (x[11].wrapping_add(x[10])).rotate_left(9);
        x[9] ^= (x[8].wrapping_add(x[11])).rotate_left(13);
        x[10] ^= (x[9].wrapping_add(x[8])).rotate_left(18);
        x[12] ^= (x[15].wrapping_add(x[14])).rotate_left(7);
        x[13] ^= (x[12].wrapping_add(x[15])).rotate_left(9);
        x[14] ^= (x[13].wrapping_add(x[12])).rotate_left(13);
        x[15] ^= (x[14].wrapping_add(x[13])).rotate_left(18);
    }
    for i in 0..16 {
        x[i] = x[i].wrapping_add(orig[i]);
    }
}

fn block_mix(input: &[u32], out: &mut [u32], r: usize) {
    let mut x = [0u32; 16];
    x.copy_from_slice(&input[(2 * r - 1) * 16..2 * r * 16]);
    for i in 0..2 * r {
        for j in 0..16 {
            x[j] ^= input[i * 16 + j];
        }
        salsa208(&mut x);
        let dest = if i % 2 == 0 { i / 2 } else { r + i / 2 };
        out[dest * 16..dest * 16 + 16].copy_from_slice(&x);
    }
}

fn ro_mix(block: &[u32], n: usize, r: usize) -> Vec<u32> {
    let block_len = 32 * r;
    let mut v = vec![0u32; n * block_len];
    let mut x = block.to_vec();
    let mut y = vec![0u32; block_len];
    for i in 0..n {
        v[i * block_len..(i + 1) * block_len].copy_from_slice(&x);
        block_mix(&x, &mut y, r);
        std::mem::swap(&mut x, &mut y);
    }
    for _ in 0..n {
        // integerify: little-endian u64 of the last block's first words
        let last = (2 * r - 1) * 16;
        let j = ((x[last] as u64 | (x[last + 1] as u64) << 32) % n as u64) as usize;
        for k in 0..block_len {
            x[k] ^= v[j * block_len + k];
        }
        block_mix(&x, &mut y, r);
        std::mem::swap(&mut x, &mut y);
    }
    x
}

fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], dk_len: usize) -> Vec<u8> {
    // scrypt uses exactly 1 iteration.
    let mut out = Vec::new();
    let mut block_index = 1u32;
    while out.len() < dk_len {
        let mut data = salt.to_vec();
        data.extend_from_slice(&block_index.to_be_bytes());
        out.extend_from_slice(&hmac_sha256(password, &data));
        block_index += 1;
    }
    out.truncate(dk_len);
    out
}

pub fn scrypt(password: &[u8], salt: &[u8], n: usize, r: usize, p: usize, dk_len: usize) -> Vec<u8> {
    let b = pbkdf2_hmac_sha256(password, salt, p * 128 * r);
    let mut words: Vec<u32> = b
        .chunks_exact(4)
        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect();
    for i in 0..p {
        let mixed = ro_mix(&words[i * 32 * r..(i + 1) * 32 * r], n, r);
        words[i * 32 * r..(i + 1) * 32 * r].copy_from_slice(&mixed);
    }
    let b: Vec<u8> = words.iter().flat_map(|w| w.to_le_bytes()).collect();
    pbkdf2_hmac_sha256(password, &b, dk_len)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_vectors() {
        assert_eq!(
            sha256_hex(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        // 56-byte FIPS vector (padding edge).
        assert_eq!(
            sha256_hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn hmac_rfc4231() {
        // Case 1: key 0x0b*20, data "Hi There".
        assert_eq!(
            hex(&hmac_sha256(&[0x0b; 20], b"Hi There")),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
        // Case 6: key longer than block size.
        assert_eq!(
            hex(&hmac_sha256(
                &[0xaa; 131],
                b"Test Using Larger Than Block-Size Key - Hash Key First"
            )),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn expiry_token_roundtrip_and_tamper() {
        let tok = mint_expiry_token(Some("s"), "alert-view:abc:9999", 9999).unwrap();
        assert!(verify_expiry_token(Some("s"), &tok, 1000, |e| format!("alert-view:abc:{e}")));
        assert!(!verify_expiry_token(Some("s"), &tok, 10000, |e| format!("alert-view:abc:{e}")));
        assert!(!verify_expiry_token(Some("x"), &tok, 1000, |e| format!("alert-view:abc:{e}")));
        assert!(!verify_expiry_token(None, &tok, 1000, |e| format!("alert-view:abc:{e}")));
        assert!(mint_expiry_token(None, "p", 1).is_none());
        assert!(mint_expiry_token(Some(""), "p", 1).is_none());
    }

    #[test]
    fn bignum_modpow_small_rsa() {
        // Classic textbook RSA: p=61 q=53 n=3233 e=17 d=2753; 65^17 mod n = 2790, back = 65.
        let n = big_from_bytes_be(&3233u32.to_be_bytes());
        let enc = big_modpow(&vec![65], &vec![17], &n);
        assert_eq!(enc, vec![2790]);
        assert_eq!(big_modpow(&enc, &vec![2753], &n), vec![65]);
    }

    #[test]
    fn uuid_shape() {
        let u = random_uuid();
        assert_eq!(u.len(), 36);
        assert_eq!(&u[14..15], "4");
    }
}
