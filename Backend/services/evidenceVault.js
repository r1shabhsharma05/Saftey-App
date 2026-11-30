// 🔐 Evidence Vault — SafeLife 2.0 Day 27 (plan §6 D27, §3 F5).
//
// The vault proves the recorded evidence is intact: for each
// registered chunk (vault order — audio, then video, by index) the
// server downloads the bytes from the private `evidence` Storage
// bucket, SHA-256s them, and chains the hashes — chain[i] =
// sha256(chain[i-1] + sha256(bytes[i])), chain[-1] = "". Change one
// byte anywhere and every chain hash after it (including the root)
// changes, so a tampered chunk is caught, not silently trusted.
//
// The server never sees the bytes at register time (the app uploads
// straight to Storage), so hashing happens here at verify time —
// the vault reads bytes it can verify itself. A chunk whose bytes
// are missing from the bucket is listed in `missing` and fails the
// vault (ok:false), never silently skipped.
//
// Degradation: without SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY the
// vault cannot download bytes, so verify returns ok:false with
// reason "storage_not_configured" and the registry list unverified —
// the endpoint still answers 200, the failure is inside the payload.
// Nothing here ever throws.
const crypto = require("node:crypto");
const axios = require("axios");
const evidenceStore = require("./evidenceStore");

const sha256hex = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// Pure chain over per-chunk SHA-256 hex strings, in vault order.
// Returns { chain, rootHash } — rootHash is null for zero chunks.
const computeChain = (hashes) => {
  const chain = [];
  let prev = "";
  for (const h of hashes) {
    prev = sha256hex(Buffer.from(prev + h, "utf8"));
    chain.push(prev);
  }
  return { chain, rootHash: chain.length ? chain[chain.length - 1] : null };
};

// Production transport: one Storage object download with the
// service_role key (server-side only — the bucket is private and the
// app's anon key cannot read it). The test seam replaces this
// wholesale; the verifiers below never see axios directly.
const defaultDownload = async (storagePath) => {
  const url = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!url || !key) return { ok: false, reason: "storage_not_configured" };
  const encoded = storagePath
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  try {
    const resp = await axios({
      method: "GET",
      url: `${url}/storage/v1/object/evidence/${encoded}`,
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      responseType: "arraybuffer",
      timeout: 10000,
    });
    return { ok: true, bytes: Buffer.from(resp.data) };
  } catch (err) {
    return { ok: false, reason: err.response?.status === 404 ? "not_found" : err.message };
  }
};

let downloadChunkBytes = defaultDownload;

const storageConfigured = () => Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);

// M-07: the vault is a cost sink without bounds — it downloaded
// every registered chunk sequentially, no cache, with `bytes` a
// client claim the server never verified. Bounds, all in one place:
// - MAX_VERIFY_CHUNKS (100/call): a vault call verifies at most
//   this many chunks, in vault order; the rest are reported as
//   skipped, never silently dropped from the result.
// - Unknown sizes are untrusted: when ANY chunk's claimed size is
//   missing, the count cap drops to 10 for that call (a lying
//   registry cannot smuggle 100 unbounded downloads past the cap).
// - MAX_VERIFY_BYTES (500 MB/call) is enforced on ACTUAL downloaded
//   bytes, not the claim: the loop stops the moment the ceiling is
//   crossed, so a chunk whose real size dwarfs its claim still
//   cannot blow the call up.
// - Results are cached 60 s by (alertId + registry fingerprint):
//   a re-verify of an unchanged registry costs nothing. The
//   fingerprint covers paths + claimed sizes, so a changed registry
//   is a different cache key.
const MAX_VERIFY_CHUNKS = 100;
const MAX_VERIFY_CHUNKS_UNKNOWN_SIZE = 10;
const MAX_VERIFY_BYTES = 500 * 1024 * 1024;
const VAULT_CACHE_TTL_MS = 60 * 1000;
const vaultCache = new Map(); // key -> { at, vault }

const vaultCacheKey = (alertId, chunks) => {
  const fp = chunks.map((c) => `${c.storagePath}:${Number.isFinite(c.bytes) ? c.bytes : "?"}`).join("|");
  return `${alertId}:${sha256hex(Buffer.from(fp, "utf8"))}`;
};

// Verify registered chunks for one alert, bounded (see above).
// Always returns a vault object, never throws.
const verifyAlert = async (alertId) => {
  const chunks = await evidenceStore.list(alertId);
  const verifiedAt = new Date().toISOString();
  // Zero chunks is an honest empty vault — nothing to download, so
  // storage config is irrelevant here (checked below only when
  // there is actually something to verify).
  if (chunks.length === 0) {
    return { alertId, ok: true, verified: false, reason: null, chunks: [], rootHash: null, missing: [], skipped: [], totalChunks: 0, verifiedChunks: 0, truncated: false, verifiedAt };
  }
  // Short-TTL cache on the unchanged registry (see above).
  const cacheKey = vaultCacheKey(alertId, chunks);
  const cached = vaultCache.get(cacheKey);
  if (cached && Date.now() - cached.at < VAULT_CACHE_TTL_MS) {
    return cached.vault;
  }
  const finish = (vault) => {
    if (vaultCache.size > 500) vaultCache.clear();
    vaultCache.set(cacheKey, { at: Date.now(), vault });
    return vault;
  };
  if (!storageConfigured()) {
    return finish({
      alertId,
      ok: false,
      verified: false,
      reason: "storage_not_configured",
      chunks: chunks.map((c) => ({ ...c, sha256: null, chainHash: null, verified: false })),
      rootHash: null,
      missing: chunks.map((c) => c.storagePath),
      skipped: [],
      totalChunks: chunks.length,
      verifiedChunks: 0,
      truncated: false,
      verifiedAt,
    });
  }
  // Unknown-size chunks shrink the count cap (see above).
  const unknownSize = chunks.some((c) => !Number.isFinite(c.bytes) || c.bytes <= 0);
  const chunkCap = unknownSize ? MAX_VERIFY_CHUNKS_UNKNOWN_SIZE : MAX_VERIFY_CHUNKS;
  const hashes = [];
  const verifiedChunks = [];
  const missing = [];
  const skipped = [];
  let totalBytes = 0;
  let truncated = false;
  let truncateReason = null;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (i >= chunkCap) {
      truncated = true;
      truncateReason = "chunk_cap_exceeded";
      skipped.push(chunk.storagePath);
      verifiedChunks.push({ ...chunk, sha256: null, chainHash: null, verified: false });
      continue;
    }
    const dl = await downloadChunkBytes(chunk.storagePath);
    if (!dl.ok) {
      missing.push(chunk.storagePath);
      verifiedChunks.push({ ...chunk, sha256: null, chainHash: null, verified: false });
      continue;
    }
    // Byte ceiling on ACTUAL bytes (see above): a chunk that would
    // cross it is skipped, not downloaded-twice or half-hashed.
    if (totalBytes + dl.bytes.length > MAX_VERIFY_BYTES) {
      truncated = true;
      truncateReason = "byte_ceiling_exceeded";
      skipped.push(chunk.storagePath);
      verifiedChunks.push({ ...chunk, sha256: null, chainHash: null, verified: false });
      // Everything after the ceiling is skipped too — same reason.
      for (let j = i + 1; j < chunks.length; j++) {
        skipped.push(chunks[j].storagePath);
        verifiedChunks.push({ ...chunks[j], sha256: null, chainHash: null, verified: false });
      }
      break;
    }
    totalBytes += dl.bytes.length;
    const hash = sha256hex(dl.bytes);
    hashes.push(hash);
    verifiedChunks.push({ ...chunk, sha256: hash, chainHash: null, verified: true });
  }
  const { chain, rootHash } = computeChain(hashes);
  // Chain hashes attach only to verified chunks, in vault order.
  // When truncated, rootHash covers the VERIFIED prefix only.
  let i = 0;
  for (const vc of verifiedChunks) {
    if (vc.verified) vc.chainHash = chain[i++];
  }
  return finish({
    alertId,
    ok: missing.length === 0 && !truncated,
    verified: missing.length === 0 && !truncated && chunks.length > 0,
    reason: missing.length ? "chunks_missing_from_storage" : truncateReason,
    chunks: verifiedChunks,
    rootHash,
    missing,
    skipped,
    totalChunks: chunks.length,
    verifiedChunks: hashes.length,
    truncated,
    verifiedAt,
  });
};

// The shareable integrity proof: everything a third party needs to
// re-verify the evidence independently (re-download each chunk from
// the bucket by path, re-hash, re-chain, compare rootHash).
const buildProof = (vault) => ({
  version: 1,
  alertId: vault.alertId,
  exportedAt: new Date().toISOString(),
  verified: vault.verified,
  rootHash: vault.rootHash,
  verifiedAt: vault.verifiedAt,
  // M-07: a truncated vault is never `verified`, and the proof says
  // why — otherwise a consumer re-verifying would see fewer chunks
  // than the registry with no explanation. rootHash covers the
  // VERIFIED prefix only when truncated.
  truncated: vault.truncated ?? false,
  reason: vault.reason ?? null,
  totalChunks: vault.totalChunks ?? vault.chunks.length,
  verifiedChunks: vault.verifiedChunks ?? vault.chunks.filter((c) => c.verified).length,
  chunks: vault.chunks.map((c) => ({
    kind: c.kind,
    index: c.index,
    storagePath: c.storagePath,
    bytes: c.bytes,
    mime: c.mime,
    uploadedAt: c.uploadedAt,
    sha256: c.sha256,
    chainHash: c.chainHash,
    verified: c.verified,
  })),
});

module.exports = {
  sha256hex,
  computeChain,
  verifyAlert,
  buildProof,
  MAX_VERIFY_CHUNKS,
  MAX_VERIFY_CHUNKS_UNKNOWN_SIZE,
  MAX_VERIFY_BYTES,
  VAULT_CACHE_TTL_MS,
  // Test seam only — pass null to restore the production transport.
  _setStorageDownload: (fn) => {
    downloadChunkBytes = fn || defaultDownload;
  },
  // Test seam only.
  _clearVaultCache: () => vaultCache.clear(),
};
