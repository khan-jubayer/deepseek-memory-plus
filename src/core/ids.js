/**
 * Small pure helpers shared by every core module: hashing, the per-install
 * nonce, and sanitising of memory keys and values.
 *
 * No DOM, no chrome.*, no imports.
 */

const NONCE_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const NONCE_RE = /^[a-z0-9]{8,32}$/;

/**
 * 32-bit FNV-1a hash of a string, as 8 lowercase hex characters.
 * Used for skill change detection and proposal ids. Not cryptographic.
 * @param {string} str
 * @returns {string}
 */
export function fnv1a(str) {
  const text = String(str ?? "");
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    // 32-bit multiply by the FNV prime 16777619, without leaving int32 range.
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Random nonce of [a-z0-9]. Uses crypto.getRandomValues when it exists and
 * falls back to Math.random (only in environments without Web Crypto).
 * @param {number} [len]
 * @returns {string}
 */
export function makeNonce(len = 12) {
  const size = Math.max(8, Math.min(32, Math.floor(Number(len) || 12)));
  const bytes = new Uint8Array(size);
  const webCrypto = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (webCrypto && typeof webCrypto.getRandomValues === "function") {
    // Rejection sampling keeps the distribution uniform over 36 symbols.
    let out = "";
    while (out.length < size) {
      webCrypto.getRandomValues(bytes);
      for (let i = 0; i < bytes.length && out.length < size; i += 1) {
        if (bytes[i] < 252) out += NONCE_ALPHABET[bytes[i] % 36];
      }
    }
    return out;
  }
  let out = "";
  for (let i = 0; i < size; i += 1) {
    out += NONCE_ALPHABET[Math.floor(Math.random() * 36)];
  }
  return out;
}

/**
 * @param {unknown} s
 * @returns {boolean}
 */
export function isValidNonce(s) {
  return typeof s === "string" && NONCE_RE.test(s);
}

/**
 * Memory keys are lowercase snake_case, at most 64 characters.
 * Anything else becomes "_"; runs of "_" collapse; leading and trailing "_"
 * are removed. Returns "" when nothing usable is left.
 * @param {unknown} input
 * @returns {string}
 */
export function sanitizeKey(input) {
  return String(input ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 64)
    .replace(/^_+|_+$/g, "");
}

/**
 * @param {unknown} input
 * @returns {"always" | "called"}
 */
export function normalizeImportance(input) {
  return String(input ?? "").trim().toLowerCase() === "always" ? "always" : "called";
}

/**
 * Clean a memory value: a string, without control characters (newlines and
 * tabs become single spaces around text, runs of blank lines collapse),
 * trimmed, and cut to `max` characters without splitting a surrogate pair.
 * @param {unknown} input
 * @param {number} [max]
 * @returns {string}
 */
export function cleanValue(input, max = 500) {
  if (input === null || input === undefined) return "";
  if (typeof input === "object") return "";
  let text = String(input)
    .replace(/\r\n?/g, "\n")
    // Control characters except newline and tab.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\t/g, " ")
    .replace(/[ ]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const limit = Math.max(1, Math.floor(Number(max) || 500));
  if (text.length > limit) {
    text = text.slice(0, limit);
    // Do not leave half of a surrogate pair at the end.
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
    text = text.trimEnd();
  }
  return text;
}
