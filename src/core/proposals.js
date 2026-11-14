/**
 * Turn the save block of an assistant answer into clean memory proposals,
 * and compare a proposal with the memories that already exist.
 * See docs/DESIGN.md section 6.3.
 *
 * No DOM, no chrome.*, imports only from src/core.
 */

import { fnv1a, sanitizeKey, cleanValue, normalizeImportance } from "./ids.js";
import { findSaveBlocks } from "./blocks.js";

const SIMILAR_AT = 0.7;
/** A value shorter than this is not used for the "one contains the other" test. */
const MIN_CONTAINED_CHARS = 3;

// The example text of the save protocol and of the reminder (blocks.js).
const PLACEHOLDER_KEYS = new Set(["snake_case_key"]);
const PLACEHOLDER_VALUES = new Set([
  "short fact in the user's own language",
  "short fact in the users own language",
  "…",
  "...",
]);
// A value that is nothing but <something>, [something] or {something}.
const BRACKETED_RE = /^(?:<[^<>]*>|\[[^[\]]*\]|\{\{?[^{}]*\}?\})$/;

const WORD_RE = /[\p{L}\p{N}\p{M}]+/gu;
// Scripts written without spaces: compared by character bigrams.
const UNSPACED_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/**
 * Stable id of a proposal: the same key and value always give the same id.
 * @param {{ key: string, value: string }} item
 * @returns {string}
 */
export function proposalId(item) {
  return fnv1a(`${String(item?.key ?? "")}\u0000${String(item?.value ?? "")}`);
}

/**
 * True when the item is the protocol's own example text rather than a fact.
 * @param {{ key: string, value: string }} item
 * @returns {boolean}
 */
export function isPlaceholder(item) {
  const key = sanitizeKey(item?.key);
  if (PLACEHOLDER_KEYS.has(key)) return true;
  const value = String(item?.value ?? "")
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
    .trim();
  if (value === "") return false;
  const plain = value.toLowerCase().replace(/’/g, "'").replace(/[.!]+$/, "");
  if (PLACEHOLDER_VALUES.has(plain) || PLACEHOLDER_VALUES.has(value)) return true;
  return BRACKETED_RE.test(value);
}

/**
 * @param {unknown} text
 * @returns {Set<string>}
 */
function tokenSet(text) {
  const tokens = new Set();
  const words = String(text ?? "").toLowerCase().normalize("NFKC").match(WORD_RE) || [];
  for (const word of words) {
    if (UNSPACED_RE.test(word)) {
      const chars = Array.from(word);
      if (chars.length === 1) tokens.add(word);
      for (let i = 0; i + 1 < chars.length; i += 1) tokens.add(chars[i] + chars[i + 1]);
    } else {
      tokens.add(word);
    }
  }
  return tokens;
}

/**
 * Token Jaccard similarity of two texts, 0 to 1. Case-insensitive.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function similarity(a, b) {
  const left = tokenSet(a);
  const right = tokenSet(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/**
 * The sanitised items of the save blocks in an assistant answer that carry
 * this install's nonce. Empty items and placeholders are dropped, a key is
 * kept once (first wins), and at most `maxItems` are returned.
 * @param {string} answerText
 * @param {string} nonce
 * @param {{ maxItems?: number }} [options]
 * @returns {Array<{ key: string, value: string, importance: "always" | "called" }>}
 */
export function extractProposals(answerText, nonce, { maxItems = 5 } = {}) {
  const out = [];
  const wanted = Number(maxItems);
  const limit = Number.isFinite(wanted) ? Math.max(0, Math.floor(wanted)) : 5;
  if (limit === 0) return out;
  let blocks;
  try {
    blocks = findSaveBlocks(answerText, nonce);
  } catch {
    return out;
  }
  const seen = new Set();
  for (const block of blocks) {
    for (const raw of block.items) {
      const key = sanitizeKey(raw?.key);
      const value = cleanValue(raw?.value);
      if (!key || !value) continue;
      const item = { key, value, importance: normalizeImportance(raw?.importance) };
      if (isPlaceholder(item)) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

const comparable = (text) => String(text ?? "").toLowerCase().replace(/\s+/g, " ").trim();

/**
 * @param {unknown} memories  `{ [key]: MemoryRecord }` or `Memory[]`
 * @returns {Array<{ key: string, value: string }>}
 */
function memoryList(memories) {
  const list = [];
  if (Array.isArray(memories)) {
    for (const memory of memories) {
      if (memory && typeof memory === "object" && typeof memory.key === "string") {
        list.push({ key: memory.key, value: String(memory.value ?? "") });
      }
    }
  } else if (memories && typeof memories === "object") {
    for (const key of Object.keys(memories)) {
      const record = memories[key];
      if (record && typeof record === "object") list.push({ key, value: String(record.value ?? "") });
    }
  }
  return list;
}

/**
 * Compare a sanitised proposal with the existing memories.
 *  - "same":   the key exists with this value (nothing to do)
 *  - "update": the key exists with another value (`previousValue`)
 *  - "new":    the key does not exist; `similarKey` names an existing memory
 *              whose value is at least 0.7 similar or contains / is contained
 *              in the proposed value
 * @param {{ key: string, value: string }} item
 * @param {{ [key: string]: { value: string } } | Array<{ key: string, value: string }>} memories
 * @returns {{ kind: "new" | "update" | "same", previousValue: string | null, similarKey: string | null }}
 */
export function classifyProposal(item, memories) {
  const key = String(item?.key ?? "");
  const value = String(item?.value ?? "");
  const list = memoryList(memories);

  const existing = list.find((memory) => memory.key === key);
  if (existing) {
    if (existing.value.trim() === value.trim()) return { kind: "same", previousValue: null, similarKey: null };
    return { kind: "update", previousValue: existing.value, similarKey: null };
  }

  const mine = comparable(value);
  let similarKey = null;
  let best = 0;
  for (const memory of list) {
    const theirs = comparable(memory.value);
    if (!mine || !theirs) continue;
    let score = similarity(mine, theirs);
    const shorter = mine.length <= theirs.length ? mine : theirs;
    const longer = shorter === mine ? theirs : mine;
    if (Array.from(shorter).length >= MIN_CONTAINED_CHARS && longer.includes(shorter)) score = Math.max(score, SIMILAR_AT);
    if (score >= SIMILAR_AT && score > best) {
      best = score;
      similarKey = memory.key;
    }
  }
  return { kind: "new", previousValue: null, similarKey };
}
