// 🔐 Code hashes — scrypt for 6-digit verification codes (M-20).
//
// WHY scrypt, not salted SHA-256: a 6-digit code has a 1M space, so
// a fast hash is brute-forceable offline in seconds once the table
// is read. scrypt (Node stdlib — no new dependency) makes each guess
// cost ~100 ms of memory-hard work, so the same 1M space costs days,
// not seconds. The 5-attempt kill + 10-min TTL still do the online
// work; this is the offline-exposure backstop.
//
// FORMAT (self-describing, one column): new hashes are
// `scrypt$<saltHex>$<derivedHex>` and live in the same `code_hash`
// column the legacy hex lived in; the legacy salt stays in
// `code_salt`. verify() reads the format off the stored value, so
// codes issued before this change keep verifying until they expire
// (10 min) or are consumed — no data migration, no flag day. A
// successful verify CONSUMES the code (guardian.js clears the
// verification), so no legacy hash survives a successful verify to
// re-hash; the fallback exists only for the in-flight window.
const crypto = require("node:crypto");

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SALT_BYTES = 16;

// One-way hash of a code. Sync on purpose: code issue/verify are
// already sync in guardian.js, and scryptSync keeps the call sites
// unchanged (no async ripple through the phone-code service).
const hashCode = (code) => {
  const salt = crypto.randomBytes(SALT_BYTES);
  const derived = crypto.scryptSync(String(code), salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
};

const isScryptHash = (stored) => typeof stored === "string" && stored.startsWith("scrypt$");

// Constant-time compare over equal-length buffers; a length mismatch
// is a plain false (no timing oracle on the length — the lengths
// themselves are not secret).
const timingSafeEqualHex = (aHex, bHex) => {
  const a = Buffer.from(aHex, "hex");
  const b = Buffer.from(bHex, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// Verifies a code against a stored hash. `legacySalt` is the
// code_salt column value for pre-scrypt rows (null for scrypt rows).
// Returns { match, legacy }: legacy=true means the match used the
// old salted-SHA-256 format — callers that KEEP a hash after a
// successful verify should re-hash it with hashCode().
const verifyCodeHash = (code, stored, legacySalt) => {
  if (typeof stored !== "string" || !stored) return { match: false, legacy: false };
  const input = typeof code === "string" ? code : "";
  if (isScryptHash(stored)) {
    const parts = stored.split("$");
    if (parts.length !== 3) return { match: false, legacy: false };
    const [, saltHex, hashHex] = parts;
    let derived;
    try {
      derived = crypto.scryptSync(input, Buffer.from(saltHex, "hex"), SCRYPT_KEYLEN, {
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
      });
    } catch {
      return { match: false, legacy: false };
    }
    return { match: timingSafeEqualHex(derived.toString("hex"), hashHex), legacy: false };
  }
  // Legacy: salted SHA-256 hex, `sha256("<salt>:<code>")`.
  if (typeof legacySalt !== "string" || !legacySalt) return { match: false, legacy: false };
  const attempt = crypto.createHash("sha256").update(`${legacySalt}:${input}`).digest("hex");
  return { match: timingSafeEqualHex(attempt, stored), legacy: true };
};

module.exports = { hashCode, verifyCodeHash, isScryptHash };
