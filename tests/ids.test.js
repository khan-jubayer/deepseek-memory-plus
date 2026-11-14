import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fnv1a,
  makeNonce,
  isValidNonce,
  sanitizeKey,
  normalizeImportance,
  cleanValue,
} from "../src/core/ids.js";

test("fnv1a matches the published FNV-1a 32-bit test vectors", () => {
  assert.equal(fnv1a(""), "811c9dc5");
  assert.equal(fnv1a("a"), "e40c292c");
  assert.equal(fnv1a("foobar"), "bf9cf968");
});

test("fnv1a is stable, 8 hex chars, and sensitive to small changes", () => {
  const a = fnv1a("skill content v1");
  assert.match(a, /^[0-9a-f]{8}$/);
  assert.equal(a, fnv1a("skill content v1"));
  // Same length, different content: the v1 length-based fingerprint missed this.
  assert.notEqual(a, fnv1a("skill content v2"));
});

test("fnv1a tolerates null and undefined", () => {
  assert.equal(fnv1a(null), fnv1a(""));
  assert.equal(fnv1a(undefined), fnv1a(""));
});

test("makeNonce produces valid, distinct nonces of the requested length", () => {
  const seen = new Set();
  for (let i = 0; i < 200; i += 1) {
    const n = makeNonce();
    assert.equal(n.length, 12);
    assert.ok(isValidNonce(n), n);
    seen.add(n);
  }
  assert.equal(seen.size, 200);
  assert.equal(makeNonce(20).length, 20);
  // Out-of-range lengths are clamped into the valid range.
  assert.equal(makeNonce(2).length, 8);
  assert.equal(makeNonce(500).length, 32);
});

test("isValidNonce rejects anything that is not 8-32 chars of [a-z0-9]", () => {
  assert.ok(isValidNonce("abc12345"));
  assert.ok(!isValidNonce("abc1234"));
  assert.ok(!isValidNonce("ABC12345"));
  assert.ok(!isValidNonce("abc 12345"));
  assert.ok(!isValidNonce('abc12345"'));
  assert.ok(!isValidNonce(12345678));
  assert.ok(!isValidNonce(null));
  assert.ok(!isValidNonce("a".repeat(33)));
});

test("sanitizeKey makes lowercase snake_case", () => {
  assert.equal(sanitizeKey("User Name"), "user_name");
  assert.equal(sanitizeKey("  project-TaskBoard!! "), "project_taskboard");
  assert.equal(sanitizeKey("__a__b__"), "a_b");
  assert.equal(sanitizeKey("tech.stack/v2"), "tech_stack_v2");
});

test("sanitizeKey returns empty for unusable input and caps at 64", () => {
  assert.equal(sanitizeKey(""), "");
  assert.equal(sanitizeKey(null), "");
  assert.equal(sanitizeKey("!!!"), "");
  assert.equal(sanitizeKey("নাম"), "");
  const long = sanitizeKey("k".repeat(200));
  assert.equal(long.length, 64);
  // A cut that lands on an underscore must not leave it trailing.
  assert.equal(sanitizeKey("a".repeat(63) + "_b"), "a".repeat(63));
});

test("normalizeImportance only accepts 'always', case-insensitively", () => {
  assert.equal(normalizeImportance("always"), "always");
  assert.equal(normalizeImportance(" ALWAYS "), "always");
  assert.equal(normalizeImportance("called"), "called");
  assert.equal(normalizeImportance("high"), "called");
  assert.equal(normalizeImportance(undefined), "called");
});

test("cleanValue trims, removes control characters and keeps other scripts", () => {
  assert.equal(cleanValue("  hello \u0000world\u0007  "), "hello world");
  assert.equal(cleanValue("আমার নাম জুবায়ের"), "আমার নাম জুবায়ের");
  assert.equal(cleanValue("a\r\nb\rc"), "a\nb\nc");
  assert.equal(cleanValue("a\n\n\n\n\nb"), "a\n\nb");
  assert.equal(cleanValue("a\tb"), "a b");
});

test("cleanValue returns empty for null, undefined and objects", () => {
  assert.equal(cleanValue(null), "");
  assert.equal(cleanValue(undefined), "");
  assert.equal(cleanValue({ a: 1 }), "");
  assert.equal(cleanValue(["x"]), "");
  assert.equal(cleanValue(42), "42");
});

test("cleanValue cuts to max without splitting a surrogate pair", () => {
  assert.equal(cleanValue("x".repeat(600)).length, 500);
  assert.equal(cleanValue("abcdef", 3), "abc");
  const emoji = "ab😀"; // the emoji is two UTF-16 code units
  assert.equal(cleanValue(emoji, 3), "ab");
  assert.equal(cleanValue(emoji, 4), "ab😀");
});
