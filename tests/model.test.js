import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SCHEMA_VERSION,
  DEFAULT_SETTINGS,
  normalizeSettings,
  normalizeMemories,
  normalizeSkills,
  skillHash,
  normalizeLedger,
  normalizeProposals,
  buildBackup,
  parseBackup,
  mergeMemories,
  parseAssistantExport,
  EXPORT_PROMPT,
} from "../src/core/model.js";
import { fnv1a } from "../src/core/ids.js";

const NOW = 1_800_000_000_000;

function record(value, extra = {}) {
  return {
    value,
    importance: "called",
    label: "",
    enabled: true,
    pinned: false,
    createdAt: 1000,
    updatedAt: 1000,
    lastUsedAt: 0,
    useCount: 0,
    source: "manual",
    ...extra,
  };
}

// ── Settings ──

test("SCHEMA_VERSION and DEFAULT_SETTINGS match the design", () => {
  assert.equal(SCHEMA_VERSION, 2);
  assert.deepEqual(DEFAULT_SETTINGS, {
    enabled: true,
    saveMode: "ask",
    budget: "medium",
    skipWhenSearch: false,
    shareGuard: true,
    showPill: true,
    pillPosition: "bottom-right",
    reminderEvery: 8,
    locale: "en",
    syncLocale: true,
  });
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS));
});

test("normalizeSettings returns defaults for anything that is not an object", () => {
  for (const raw of [undefined, null, 5, "x", [], true]) {
    assert.deepEqual(normalizeSettings(raw), { ...DEFAULT_SETTINGS });
  }
  assert.notEqual(normalizeSettings(null), DEFAULT_SETTINGS);
});

test("normalizeSettings migrates v1 disableMemory", () => {
  const v1 = { disableMemory: true, locale: "bn", syncLocale: false };
  const out = normalizeSettings(v1);
  assert.equal(out.enabled, false);
  assert.equal(out.locale, "bn");
  assert.equal(out.syncLocale, false);
  assert.equal("disableMemory" in out, false);
  assert.equal(normalizeSettings({ disableMemory: false }).enabled, true);
  // An explicit v2 switch wins over the stale v1 field.
  assert.equal(normalizeSettings({ disableMemory: true, enabled: true }).enabled, true);
});

test("normalizeSettings keeps valid values and replaces invalid ones", () => {
  const out = normalizeSettings({
    enabled: false,
    saveMode: "auto",
    budget: "all",
    skipWhenSearch: true,
    shareGuard: false,
    showPill: false,
    pillPosition: "top-right",
    reminderEvery: 3,
    locale: "zh-cn",
    syncLocale: false,
    extra: "dropped",
  });
  assert.deepEqual(out, {
    enabled: false,
    saveMode: "auto",
    budget: "all",
    skipWhenSearch: true,
    shareGuard: false,
    showPill: false,
    pillPosition: "top-right",
    reminderEvery: 3,
    locale: "zh-cn",
    syncLocale: false,
  });
  const bad = normalizeSettings({
    enabled: "yes",
    saveMode: "always",
    budget: "huge",
    pillPosition: "middle",
    reminderEvery: "8",
    locale: "<script>",
    showPill: 1,
  });
  assert.deepEqual(bad, { ...DEFAULT_SETTINGS });
  assert.equal(normalizeSettings({ reminderEvery: 0 }).reminderEvery, 1);
  assert.equal(normalizeSettings({ reminderEvery: 1e9 }).reminderEvery, 100);
  assert.equal(normalizeSettings({ reminderEvery: 4.6 }).reminderEvery, 5);
  assert.equal(normalizeSettings({ reminderEvery: NaN }).reminderEvery, 8);
});

test("normalizeSettings ignores inherited and prototype-named fields", () => {
  const raw = JSON.parse('{"__proto__":{"enabled":false,"saveMode":"off"},"constructor":{"x":1}}');
  assert.deepEqual(normalizeSettings(raw), { ...DEFAULT_SETTINGS });
  assert.deepEqual(normalizeSettings(Object.create({ enabled: false })), { ...DEFAULT_SETTINGS });
});

// ── Memories ──

test("normalizeMemories upgrades a v1 map", () => {
  const out = normalizeMemories(
    { name: { value: "  Jubayer ", importance: "always" }, city: { value: "Dhaka", importance: "weird" } },
    NOW,
  );
  assert.deepEqual(out, {
    name: {
      value: "Jubayer",
      importance: "always",
      label: "",
      enabled: true,
      pinned: false,
      createdAt: NOW,
      updatedAt: NOW,
      lastUsedAt: 0,
      useCount: 0,
      source: "import",
    },
    city: {
      value: "Dhaka",
      importance: "called",
      label: "",
      enabled: true,
      pinned: false,
      createdAt: NOW,
      updatedAt: NOW,
      lastUsedAt: 0,
      useCount: 0,
      source: "import",
    },
  });
});

test("normalizeMemories takes v1 timestamps from updatedAt", () => {
  const out = normalizeMemories({ name: { value: "J", importance: "always", updatedAt: 12345 } }, NOW);
  assert.equal(out.name.updatedAt, 12345);
  assert.equal(out.name.createdAt, 12345);
});

test("normalizeMemories upgrades a v1 array and skips unusable items", () => {
  const out = normalizeMemories(
    [
      { key: "Favorite Editor", value: "Neovim", importance: "called" },
      { key: "", value: "no key" },
      { key: "empty", value: "   " },
      { key: "obj", value: { nested: true } },
      { value: "no key at all" },
      null,
      "string",
      { key: "num", value: 42 },
    ],
    NOW,
  );
  assert.deepEqual(Object.keys(out), ["favorite_editor", "num"]);
  assert.equal(out.favorite_editor.value, "Neovim");
  assert.equal(out.num.value, "42");
});

test("normalizeMemories keeps a v2 map as it is, and is idempotent", () => {
  const v2 = {
    name: record("Jubayer", { importance: "always", pinned: true, source: "manual", useCount: 3, lastUsedAt: 900 }),
    lang: record("Bangla", { label: "personal", enabled: false, source: "model", createdAt: 500, updatedAt: 800 }),
  };
  const once = normalizeMemories(v2, NOW);
  assert.deepEqual(once, v2);
  assert.notEqual(once.name, v2.name);
  assert.deepEqual(normalizeMemories(once, NOW + 5), once);
});

test("normalizeMemories repairs bad field values", () => {
  const out = normalizeMemories(
    {
      k: {
        value: "v".repeat(900),
        importance: "ALWAYS",
        label: "  work\nstuff  ",
        enabled: "no",
        pinned: "yes",
        createdAt: -5,
        updatedAt: "yesterday",
        lastUsedAt: -1,
        useCount: 2.7,
        source: "alien",
      },
    },
    NOW,
  );
  assert.equal(out.k.value.length, 500);
  assert.equal(out.k.importance, "always");
  assert.equal(out.k.label, "work stuff");
  assert.equal(out.k.enabled, true);
  assert.equal(out.k.pinned, false);
  assert.equal(out.k.createdAt, NOW);
  assert.equal(out.k.updatedAt, NOW);
  assert.equal(out.k.lastUsedAt, 0);
  assert.equal(out.k.useCount, 2);
  assert.equal(out.k.source, "import");
});

test("normalizeMemories resolves key collisions by recency, else first wins", () => {
  const out = normalizeMemories(
    [
      { key: "My Key", value: "first" },
      { key: "my-key", value: "second" },
      { key: "other", value: "old", updatedAt: 10 },
      { key: "OTHER", value: "new", updatedAt: 20 },
    ],
    NOW,
  );
  assert.equal(out.my_key.value, "first");
  assert.equal(out.other.value, "new");
});

test("normalizeMemories is safe against prototype pollution", () => {
  const raw = JSON.parse(
    '{"__proto__":{"value":"polluted","importance":"always"},"constructor":{"value":"builder"},"toString":{"value":"str"},"hasOwnProperty":{"value":"hop"}}',
  );
  const out = normalizeMemories(raw, NOW);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.deepEqual(Object.keys(out).sort(), ["constructor", "hasownproperty", "proto", "tostring"]);
  assert.equal(out.proto.value, "polluted");
  assert.ok(Object.hasOwn(out, "constructor"));
  assert.equal(out.constructor.value, "builder");
  assert.equal({}.value, undefined);
  assert.equal({}.importance, undefined);
  assert.equal(typeof {}.constructor, "function");

  const fromArray = normalizeMemories(
    [
      { key: "__proto__", value: "a" },
      { key: "constructor", value: "b" },
      { key: "prototype", value: "c" },
    ],
    NOW,
  );
  assert.deepEqual(Object.keys(fromArray).sort(), ["constructor", "proto", "prototype"]);
  assert.equal({}.a, undefined);
});

test("normalizeMemories returns {} for junk and defaults `now`", () => {
  for (const raw of [undefined, null, 7, "text", true]) assert.deepEqual(normalizeMemories(raw, NOW), {});
  const before = Date.now();
  const out = normalizeMemories({ k: { value: "v" } });
  assert.ok(out.k.updatedAt >= before);
});

// ── Skills ──

test("normalizeSkills upgrades v1 skills and drops empty ones", () => {
  const out = normalizeSkills([
    { id: "a1", name: "Reviewer", usage: "code", content: "Review carefully.", active: false },
    { id: "a2", name: "Empty", content: "   " },
    { name: "No id", content: "Body" },
    { id: "a3", content: "Just content" },
    null,
    "junk",
  ]);
  assert.equal(out.length, 3);
  assert.deepEqual(out[0], { id: "a1", name: "Reviewer", usage: "code", content: "Review carefully.", active: false, updatedAt: 0 });
  assert.match(out[1].id, /^s_[0-9a-f]{8}$/);
  assert.equal(out[1].active, true);
  assert.equal(out[2].name, "Skill");
  assert.deepEqual(normalizeSkills(out), out);
  assert.deepEqual(normalizeSkills(null), []);
  assert.deepEqual(normalizeSkills({ 0: { content: "x" } }), []);
});

test("normalizeSkills makes ids unique and never uses __proto__ as an id", () => {
  const out = normalizeSkills([
    { id: "dup", name: "A", content: "one" },
    { id: "dup", name: "B", content: "two" },
    { id: "__proto__", name: "C", content: "three" },
    { id: 7, name: "D", content: "four" },
  ]);
  assert.deepEqual(
    out.map((s) => s.id).slice(0, 2),
    ["dup", "dup_2"],
  );
  assert.match(out[2].id, /^s_[0-9a-f]{8}$/);
  assert.equal(out[3].id, "7");
  assert.equal(new Set(out.map((s) => s.id)).size, 4);
});

test("skillHash follows name and content, not length or other fields", () => {
  const a = { id: "1", name: "Tone", usage: "u", content: "Be brief!", active: true, updatedAt: 1 };
  assert.match(skillHash(a), /^[0-9a-f]{8}$/);
  assert.equal(skillHash(a), fnv1a("Tone\u0000Be brief!"));
  assert.equal(skillHash(a), skillHash({ ...a, id: "2", usage: "x", active: false, updatedAt: 99 }));
  // Same length, different text: v1's length check missed this.
  assert.notEqual(skillHash(a), skillHash({ ...a, content: "Be brief?" }));
  assert.notEqual(skillHash(a), skillHash({ ...a, name: "Tune" }));
  // Moving text between name and content changes the hash.
  assert.notEqual(skillHash({ name: "ab", content: "c" }), skillHash({ name: "a", content: "bc" }));
  assert.equal(skillHash(null), skillHash({}));
});

// ── Ledger ──

test("normalizeLedger fills every field", () => {
  assert.deepEqual(normalizeLedger({ id: "s1" }), {
    id: "s1",
    firstAt: 0,
    lastAt: 0,
    turns: 0,
    protocolTurn: 0,
    sent: {},
    skills: {},
    injected: false,
    memoryOff: false,
    labels: null,
    skillOverrides: {},
  });
});

test("normalizeLedger keeps valid data, drops invalid entries, copies containers", () => {
  const raw = {
    id: "s1",
    firstAt: 10,
    lastAt: 20,
    turns: 4,
    protocolTurn: 1,
    sent: { name: 100, bad: "x", nan: NaN },
    skills: { k1: "abcd1234", k2: 5 },
    injected: true,
    memoryOff: true,
    labels: ["work", 3, "work", " home "],
    skillOverrides: { k1: false, k2: "yes" },
  };
  const out = normalizeLedger(raw);
  assert.deepEqual(out, {
    id: "s1",
    firstAt: 10,
    lastAt: 20,
    turns: 4,
    protocolTurn: 1,
    sent: { name: 100 },
    skills: { k1: "abcd1234" },
    injected: true,
    memoryOff: true,
    labels: ["work", "home"],
    skillOverrides: { k1: false },
  });
  assert.notEqual(out.sent, raw.sent);
  assert.deepEqual(normalizeLedger({ id: "s", labels: [] }).labels, []);
});

test("normalizeLedger returns null for non-ledgers and survives hostile keys", () => {
  for (const raw of [null, undefined, 3, "s1", [], {}, { id: "" }, { id: 5 }]) {
    assert.equal(normalizeLedger(raw), null);
  }
  const raw = JSON.parse('{"id":"s","sent":{"__proto__":5,"constructor":6},"skills":{"__proto__":"h"},"skillOverrides":{"__proto__":true}}');
  const out = normalizeLedger(raw);
  assert.ok(Object.hasOwn(out.sent, "__proto__"));
  assert.equal(Object.getPrototypeOf(out.sent), Object.prototype);
  assert.ok(Object.hasOwn(out.sent, "constructor"));
  assert.ok(Object.hasOwn(out.skills, "__proto__"));
  assert.equal({}.h, undefined);
});

// ── Proposals ──

test("normalizeProposals cleans items and removes duplicates", () => {
  const out = normalizeProposals([
    { pid: "p1", key: "Fav Color", value: " teal ", importance: "always", label: "x", sessionId: "s1", at: 5, kind: "update", previousValue: "blue", similarKey: null },
    { pid: "p1", key: "dup", value: "dup" },
    { key: "no_pid", value: "v" },
    { key: "", value: "v" },
    { key: "k", value: "" },
    { key: "new_kind", value: "v", kind: "weird", previousValue: "ignored", similarKey: "Other Key" },
    null,
  ]);
  assert.equal(out.length, 3);
  assert.deepEqual(out[0], {
    pid: "p1",
    key: "fav_color",
    value: "teal",
    importance: "always",
    label: "x",
    sessionId: "s1",
    at: 5,
    kind: "update",
    previousValue: "blue",
    similarKey: null,
  });
  assert.equal(out[1].pid, fnv1a("no_pid\u0000v"));
  assert.equal(out[1].kind, "new");
  assert.equal(out[1].sessionId, "");
  assert.equal(out[2].previousValue, null);
  assert.equal(out[2].similarKey, "other_key");
  assert.deepEqual(normalizeProposals("nope"), []);
  assert.deepEqual(normalizeProposals(out), out);
});

// ── Backup ──

test("backup round trip preserves everything except the nonce", () => {
  const parts = {
    meta: { schema: 2, nonce: "secretnonce1", installedAt: 111, legacyIdbImported: true },
    settings: { ...DEFAULT_SETTINGS, budget: "large", saveMode: "auto" },
    memories: {
      name: record("Jubayer", { importance: "always", pinned: true }),
      shohor: record("আমি ঢাকায় থাকি", { label: "personal", updatedAt: 2000 }),
      sumai: record("東京に住んでいます 🗼", { source: "model" }),
    },
    skills: [{ id: "k1", name: "Tone", usage: "", content: "Be brief.", active: true, updatedAt: 7 }],
    pending: [
      { pid: "p1", key: "pet", value: "cat", importance: "called", label: "", sessionId: "s", at: 9, kind: "new", previousValue: null, similarKey: null },
    ],
  };
  const backup = buildBackup(parts, NOW);
  assert.equal(backup.schema, 2);
  assert.equal(backup.exportedAt, NOW);
  const text = JSON.stringify(backup, null, 2);
  assert.equal(text.includes("secretnonce1"), false);

  const parsed = parseBackup(text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.kind, "v2");
  assert.deepEqual(parsed.data.settings, parts.settings);
  assert.deepEqual(parsed.data.memories, parts.memories);
  assert.deepEqual(parsed.data.skills, parts.skills);
  assert.deepEqual(parsed.data.pending, parts.pending);
  assert.deepEqual(parsed.data.meta, { installedAt: 111 });
  assert.equal(parsed.data.exportedAt, NOW);
});

test("buildBackup normalises its input and tolerates missing parts", () => {
  const backup = buildBackup({}, NOW);
  assert.deepEqual(backup.settings, { ...DEFAULT_SETTINGS });
  assert.deepEqual(backup.memories, {});
  assert.deepEqual(backup.skills, []);
  assert.deepEqual(backup.pending, []);
  assert.doesNotThrow(() => buildBackup(undefined, NOW));
  const v1 = buildBackup({ settings: { disableMemory: true }, memories: { a: { value: "b" } } }, NOW);
  assert.equal(v1.settings.enabled, false);
  assert.equal(v1.memories.a.updatedAt, NOW);
});

test("parseBackup recognises v1 memory exports (map and array)", () => {
  const map = parseBackup(JSON.stringify({ name: { value: "Jubayer", importance: "always" }, city: { value: "Dhaka", importance: "called" } }));
  assert.equal(map.ok, true);
  assert.equal(map.kind, "v1-memories");
  assert.deepEqual(Object.keys(map.data), ["name", "city"]);
  assert.equal(map.data.name.importance, "always");
  assert.equal(map.data.name.source, "import");
  assert.equal(map.data.name.enabled, true);

  const array = parseBackup('﻿ [{"key":"name","value":"Jubayer","importance":"always"}] ');
  assert.equal(array.ok, true);
  assert.equal(array.kind, "v1-memories");
  assert.equal(array.data.name.value, "Jubayer");
});

test("parseBackup recognises v1 skill exports", () => {
  const out = parseBackup(JSON.stringify([{ id: "x", name: "Tone", usage: "", content: "Be brief.", active: false }]));
  assert.equal(out.ok, true);
  assert.equal(out.kind, "v1-skills");
  assert.deepEqual(out.data, [{ id: "x", name: "Tone", usage: "", content: "Be brief.", active: false, updatedAt: 0 }]);
});

test("parseBackup reports errors instead of throwing", () => {
  assert.deepEqual(parseBackup(null), { ok: false, error: "not-text" });
  assert.deepEqual(parseBackup({}), { ok: false, error: "not-text" });
  assert.deepEqual(parseBackup("not json {"), { ok: false, error: "not-json" });
  assert.deepEqual(parseBackup(""), { ok: false, error: "not-json" });
  assert.deepEqual(parseBackup("[]"), { ok: false, error: "empty" });
  assert.deepEqual(parseBackup("{}"), { ok: false, error: "empty" });
  assert.deepEqual(parseBackup("42"), { ok: false, error: "unrecognised" });
  assert.deepEqual(parseBackup('"text"'), { ok: false, error: "unrecognised" });
  assert.deepEqual(parseBackup("[1,2,3]"), { ok: false, error: "unrecognised" });
  assert.deepEqual(parseBackup('{"a":1,"b":"c"}'), { ok: false, error: "unrecognised" });
  assert.deepEqual(parseBackup('{"schema":3,"memories":{}}'), { ok: false, error: "unsupported-schema" });
  assert.deepEqual(parseBackup('[{"key":"","value":""}]'), { ok: false, error: "empty" });
});

test("parseBackup is safe against prototype pollution", () => {
  const out = parseBackup('{"schema":2,"memories":{"__proto__":{"value":"evil"},"constructor":{"value":"c"}},"settings":{"__proto__":{"enabled":false}}}');
  assert.equal(out.ok, true);
  assert.deepEqual(Object.keys(out.data.memories).sort(), ["constructor", "proto"]);
  assert.equal(out.data.settings.enabled, true);
  assert.equal({}.value, undefined);
  const v1 = parseBackup('{"__proto__":{"value":"evil"}}');
  assert.equal(v1.ok, true);
  assert.deepEqual(Object.keys(v1.data), ["proto"]);
});

// ── Merge ──

test("mergeMemories in merge mode adds, updates newer, keeps the rest", () => {
  const current = {
    same: record("unchanged"),
    newer_here: record("local edit", { updatedAt: 5000 }),
    older_here: record("old text", { updatedAt: 1000, createdAt: 500, useCount: 4, lastUsedAt: 900 }),
    only_here: record("mine"),
  };
  const incoming = {
    same: record("unchanged", { updatedAt: 9999 }),
    newer_here: record("stale import", { updatedAt: 2000 }),
    older_here: record("new text", { updatedAt: 3000, createdAt: 2500, source: "import" }),
    only_there: record("theirs", { source: "import" }),
  };
  const snapshot = JSON.stringify([current, incoming]);
  const out = mergeMemories(current, incoming, "merge");
  assert.deepEqual({ added: out.added, updated: out.updated, unchanged: out.unchanged }, { added: 1, updated: 1, unchanged: 2 });
  assert.deepEqual(Object.keys(out.memories).sort(), ["newer_here", "older_here", "only_here", "only_there", "same"]);
  assert.equal(out.memories.newer_here.value, "local edit");
  assert.equal(out.memories.same.updatedAt, 1000);
  assert.deepEqual(out.memories.older_here, record("new text", { updatedAt: 3000, createdAt: 500, useCount: 4, lastUsedAt: 900, source: "import" }));
  assert.equal(out.memories.only_there.value, "theirs");
  // Inputs untouched, results are copies.
  assert.equal(JSON.stringify([current, incoming]), snapshot);
  assert.notEqual(out.memories.only_here, current.only_here);
  assert.notEqual(out.memories.only_there, incoming.only_there);
});

test("mergeMemories in replace mode keeps only the incoming records", () => {
  const current = { a: record("one"), b: record("two"), gone: record("three") };
  const incoming = { a: record("one"), b: record("TWO", { updatedAt: 1 }), c: record("four") };
  const out = mergeMemories(current, incoming, "replace");
  assert.deepEqual(Object.keys(out.memories).sort(), ["a", "b", "c"]);
  assert.equal(out.memories.b.value, "TWO");
  assert.deepEqual({ added: out.added, updated: out.updated, unchanged: out.unchanged }, { added: 1, updated: 1, unchanged: 1 });
});

test("mergeMemories tolerates junk and hostile keys", () => {
  assert.deepEqual(mergeMemories(null, undefined, "merge"), { memories: {}, added: 0, updated: 0, unchanged: 0 });
  const incoming = JSON.parse('{"__proto__":{"value":"x","importance":"called"},"constructor":{"value":"y","importance":"called"},"junk":5}');
  const out = mergeMemories({}, incoming, "merge");
  assert.equal(out.added, 2);
  assert.ok(Object.hasOwn(out.memories, "__proto__"));
  assert.ok(Object.hasOwn(out.memories, "constructor"));
  assert.equal(Object.getPrototypeOf(out.memories), Object.prototype);
  assert.equal({}.value, undefined);
  // An existing key is found only as an own property.
  const again = mergeMemories({}, { constructor: record("z"), tostring: record("w") }, "merge");
  assert.equal(again.added, 2);
  assert.equal(again.updated, 0);
});

// ── Assistant export ──

test("parseAssistantExport reads a bare JSON array", () => {
  const out = parseAssistantExport('[{"key":"Preferred Language","value":" Bangla ","importance":"ALWAYS"},{"key":"pet","value":"cat"}]');
  assert.deepEqual(out, [
    { key: "preferred_language", value: "Bangla", importance: "always" },
    { key: "pet", value: "cat", importance: "called" },
  ]);
});

test("parseAssistantExport reads an array inside a code fence with prose around it", () => {
  const text = [
    "Sure! Here is everything I remember [1]:",
    "",
    "```json",
    '[',
    '  {"key": "name", "value": "Jubayer", "importance": "always"},',
    '  {"key": "note", "value": "likes brackets ] and [ in text", "importance": "called"}',
    ']',
    "```",
    "",
    "That is the complete set.",
  ].join("\n");
  assert.deepEqual(parseAssistantExport(text), [
    { key: "name", value: "Jubayer", importance: "always" },
    { key: "note", value: "likes brackets ] and [ in text", importance: "called" },
  ]);
});

test("parseAssistantExport finds an array in plain prose and in v1 dsmemory tags", () => {
  const prose = 'Here you go: [{"key":"city","value":"ঢাকা","importance":"called"}] Hope that helps [smile].';
  assert.deepEqual(parseAssistantExport(prose), [{ key: "city", value: "ঢাকা", importance: "called" }]);
  const v1 = 'Summary [2024-01-01] - text\n<dsmemory>[{"key":"sumai","value":"東京","importance":"always"}]</dsmemory>';
  assert.deepEqual(parseAssistantExport(v1), [{ key: "sumai", value: "東京", importance: "always" }]);
});

test("parseAssistantExport accepts an object wrapping the array", () => {
  assert.deepEqual(parseAssistantExport('{"memories":[{"key":"a","value":"b","importance":"called"}]}'), [
    { key: "a", value: "b", importance: "called" },
  ]);
});

test("parseAssistantExport sanitises, de-duplicates and drops bad items", () => {
  const out = parseAssistantExport(
    JSON.stringify([
      { key: "__proto__", value: "p" },
      { key: "constructor", value: "c" },
      { key: "Dup", value: "first" },
      { key: "dup", value: "second" },
      { key: "long", value: "x".repeat(900) },
      { key: "!!!", value: "no usable key" },
      { key: "obj", value: { a: 1 } },
      { key: 5, value: "numeric key" },
      { value: "missing key" },
      { key: "ctrl", value: "a\u0000b\u0007c" },
      "string",
      null,
    ]),
  );
  assert.deepEqual(
    out.map((item) => item.key),
    ["proto", "constructor", "dup", "long", "ctrl"],
  );
  assert.equal(out[2].value, "first");
  assert.equal(out[3].value.length, 500);
  assert.equal(out[4].value, "abc");
  assert.equal({}.p, undefined);
});

test("parseAssistantExport returns [] when there is nothing usable", () => {
  for (const text of [null, undefined, 5, "", "no arrays here", "[1, 2, 3]", "[broken", "```json\n{not json}\n```", "[[[[", '{"key":"a"}']) {
    assert.deepEqual(parseAssistantExport(text), []);
  }
});

test("EXPORT_PROMPT asks for the format parseAssistantExport reads", () => {
  assert.equal(typeof EXPORT_PROMPT, "string");
  for (const word of ["JSON array", '"key"', '"value"', '"importance"', "always", "called", "snake_case"]) {
    assert.ok(EXPORT_PROMPT.includes(word), word);
  }
  // The example inside the prompt parses with our own reader.
  const example = parseAssistantExport(EXPORT_PROMPT);
  assert.equal(example.length, 2);
  assert.equal(example[0].importance, "always");
});
