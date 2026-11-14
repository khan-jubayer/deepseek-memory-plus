import { test } from "node:test";
import assert from "node:assert/strict";
import { tokenize, selectMemories } from "../src/core/relevance.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const BUDGET = { coreChars: 3000, contextChars: 1500, maxContext: 12 };

function mem(key, value, extra = {}) {
  return {
    key,
    value,
    importance: "called",
    label: "",
    enabled: true,
    pinned: false,
    createdAt: NOW - 100 * DAY,
    updatedAt: NOW - 100 * DAY,
    lastUsedAt: 0,
    useCount: 0,
    source: "manual",
    ...extra,
  };
}

function select(args) {
  return selectMemories({ recentPrompts: [], sent: {}, full: false, budget: BUDGET, now: NOW, ...args });
}

const keys = (list) => list.map((entry) => (entry.memory ? entry.memory.key : entry.key));

// ── tokenize ──

test("tokenize lower-cases, drops stop words and one-letter words", () => {
  assert.deepEqual(tokenize("The Quick brown FOX is in a box"), ["quick", "brown", "fox", "box"]);
  assert.deepEqual(tokenize("I am a x"), []);
});

test("tokenize splits on punctuation and underscores and keeps digits", () => {
  assert.deepEqual(tokenize("favorite_editor: VS-Code 2024!"), ["favorite", "editor", "vs", "code", "2024"]);
  assert.deepEqual(tokenize("user's dog"), ["user", "dog"]);
});

test("tokenize handles accented Latin and Cyrillic", () => {
  assert.deepEqual(tokenize("Café Zürich"), ["café", "zürich"]);
  assert.deepEqual(tokenize("Привет, Москва"), ["привет", "москва"]);
});

test("tokenize keeps Bengali words whole, including vowel signs", () => {
  assert.deepEqual(tokenize("আমি ঢাকায় থাকি।"), ["আমি", "ঢাকায়".normalize("NFKC"), "থাকি"]);
  assert.deepEqual(tokenize("প্রিয় খাবার বিরিয়ানি"), ["প্রিয়", "খাবার", "বিরিয়ানি"].map((w) => w.normalize("NFKC")));
});

test("tokenize splits Japanese into bigrams and skips hiragana-only pairs in mixed runs", () => {
  assert.deepEqual(tokenize("東京に住んでいます"), ["東京", "京に", "に住", "住ん"]);
  assert.deepEqual(tokenize("プログラマー"), ["プロ", "ログ", "グラ", "ラマ", "マー"]);
  // A run of hiragana alone keeps its bigrams.
  assert.deepEqual(tokenize("ありがとう"), ["あり", "りが", "がと", "とう"]);
  // A single character stays as it is.
  assert.deepEqual(tokenize("猫 dog"), ["猫", "dog"]);
});

test("tokenize splits Chinese and Thai into bigrams and separates scripts", () => {
  assert.deepEqual(tokenize("我喜欢编程"), ["我喜", "喜欢", "欢编", "编程"]);
  assert.deepEqual(tokenize("東京tower"), ["東京", "tower"]);
  const thai = tokenize("ฉันชอบแมว");
  assert.ok(thai.length > 3);
  assert.ok(thai.every((token) => Array.from(token).length === 2));
});

test("tokenize folds full-width forms and tolerates non-strings", () => {
  assert.deepEqual(tokenize("ＰＹＴＨＯＮ"), ["python"]);
  assert.deepEqual(tokenize(null), []);
  assert.deepEqual(tokenize(undefined), []);
  assert.deepEqual(tokenize(42), []);
  assert.deepEqual(tokenize(""), []);
});

// ── selectMemories: core ──

test("core memories are always chosen, pinned first, then most recent", () => {
  const memories = [
    mem("old_rule", "Always answer briefly", { importance: "always", updatedAt: NOW - 50 * DAY }),
    mem("new_rule", "Use metric units", { importance: "always", updatedAt: NOW - 1 * DAY }),
    mem("pinned_note", "Works night shifts", { pinned: true, updatedAt: NOW - 90 * DAY }),
  ];
  const out = select({ memories, prompt: "completely unrelated question" });
  assert.deepEqual(keys(out.core), ["pinned_note", "new_rule", "old_rule"]);
  assert.deepEqual(out.context, []);
  assert.deepEqual(out.dropped, { core: [], context: [] });
});

test("core cap drops what does not fit and reports it", () => {
  const memories = [
    mem("a", "x".repeat(60), { importance: "always", updatedAt: 3 }),
    mem("b", "y".repeat(60), { importance: "always", updatedAt: 2 }),
    mem("c", "z".repeat(10), { importance: "always", updatedAt: 1 }),
  ];
  const out = select({ memories, prompt: "hi there", budget: { ...BUDGET, coreChars: 90 } });
  // "- a: " + 60 = 65 fits, b (65) does not, c (15) still fits.
  assert.deepEqual(keys(out.core), ["a", "c"]);
  assert.deepEqual(out.dropped.core, ["b"]);
});

// ── selectMemories: contextual ──

test("a full send takes every contextual memory when they all fit", () => {
  const memories = [mem("pet", "Has a cat named Miso"), mem("city", "Lives in Lisbon")];
  const out = select({ memories, prompt: "what is 2 + 2", full: true });
  assert.deepEqual(keys(out.context).sort(), ["city", "pet"]);
  assert.ok(out.context.every((entry) => typeof entry.score === "number"));
});

test("a full send that does not fit falls back to matching memories only", () => {
  const memories = [
    mem("pet", "Has a cat named Miso " + "a".repeat(80)),
    mem("city", "Lives in Lisbon " + "b".repeat(80)),
    mem("job", "Works as a nurse " + "c".repeat(80)),
  ];
  const out = select({
    memories,
    prompt: "what should I feed my cat?",
    full: true,
    budget: { ...BUDGET, contextChars: 150 },
  });
  assert.deepEqual(keys(out.context), ["pet"]);
  assert.deepEqual(out.dropped.context, []);
});

test("a follow-up sends only memories that match the prompt", () => {
  const memories = [mem("pet", "Has a cat named Miso"), mem("city", "Lives in Lisbon")];
  const out = select({ memories, prompt: "Any good restaurants in Lisbon?" });
  assert.deepEqual(keys(out.context), ["city"]);
  assert.ok(out.context[0].score > 0);
});

test("stop words alone never produce a match", () => {
  const memories = [mem("note", "This is what it is")];
  const out = select({ memories, prompt: "what is this and where is that" });
  assert.deepEqual(out.context, []);
});

test("a match in the key counts more than a match in the value", () => {
  const memories = [mem("python_level", "Advanced"), mem("hobby", "Keeps a python as a pet")];
  const out = select({ memories, prompt: "help me with python" });
  assert.deepEqual(keys(out.context), ["python_level", "hobby"]);
  assert.ok(Math.abs(out.context[0].score / out.context[1].score - 1.5) < 1e-9);
});

test("rare tokens outweigh common ones (inverse document frequency)", () => {
  const memories = [
    mem("m1", "project alpha uses rust"),
    mem("m2", "project beta uses go"),
    mem("m3", "project gamma uses zig"),
  ];
  const out = select({ memories, prompt: "project rust" });
  assert.equal(keys(out.context)[0], "m1");
  assert.ok(out.context[0].score > out.context[1].score);
});

test("recently updated memories get a 10% boost", () => {
  const memories = [
    mem("old_bike", "rides a bicycle daily", { updatedAt: NOW - 60 * DAY }),
    mem("new_bike", "rides a bicycle weekly", { updatedAt: NOW - 2 * DAY }),
  ];
  const out = select({ memories, prompt: "bicycle" });
  assert.deepEqual(keys(out.context), ["new_bike", "old_bike"]);
  assert.ok(Math.abs(out.context[0].score / out.context[1].score - 1.1) < 1e-9);
});

test("long Latin tokens match on a shared 5-character prefix at 0.7 weight", () => {
  const exact = select({ memories: [mem("m", "enjoys programming")], prompt: "programming" });
  const prefix = select({ memories: [mem("m", "enjoys programming")], prompt: "programmer" });
  assert.equal(prefix.context.length, 1);
  assert.ok(Math.abs(prefix.context[0].score / exact.context[0].score - 0.7) < 1e-9);
  // Short tokens do not prefix-match.
  assert.deepEqual(select({ memories: [mem("m", "likes cats")], prompt: "catalog" }).context, []);
});

test("previous prompts count at half weight, and only the last two", () => {
  const memories = [mem("m", "owns a telescope")];
  const direct = select({ memories, prompt: "telescope" });
  const viaRecent = select({ memories, prompt: "and how much?", recentPrompts: ["which telescope to buy"] });
  assert.equal(viaRecent.context.length, 1);
  assert.ok(Math.abs(viaRecent.context[0].score / direct.context[0].score - 0.5) < 1e-9);
  const tooOld = select({
    memories,
    prompt: "and how much?",
    recentPrompts: ["which telescope to buy", "something else", "another thing"],
  });
  assert.deepEqual(tooOld.context, []);
});

test("the contextual budget and the count limit are enforced, best first", () => {
  const memories = [];
  for (let i = 0; i < 20; i += 1) memories.push(mem(`garden_${i}`, `garden note number ${i}`));
  const byCount = select({ memories, prompt: "garden" });
  assert.equal(byCount.context.length, 12);
  assert.equal(byCount.dropped.context.length, 8);

  const line = "- garden_0: garden note number 0".length;
  const bySize = select({ memories, prompt: "garden", budget: { ...BUDGET, contextChars: line * 2 } });
  assert.equal(bySize.context.length, 2);
  assert.equal(bySize.dropped.context.length, 18);
});

test("an unlimited budget still sends everything on a full send", () => {
  const memories = [];
  for (let i = 0; i < 40; i += 1) memories.push(mem(`fact_${i}`, "v".repeat(400)));
  const out = select({
    memories,
    prompt: "hello",
    full: true,
    budget: { coreChars: 3000, contextChars: Infinity, maxContext: 12 },
  });
  assert.equal(out.context.length, 40);
});

// ── selectMemories: send once ──

test("a memory already sent at the same updatedAt is not chosen again", () => {
  const memories = [
    mem("name", "Jubayer", { importance: "always", updatedAt: 100 }),
    mem("city", "Lives in Dhaka", { updatedAt: 200 }),
  ];
  const sent = { name: 100, city: 200 };
  const out = select({ memories, prompt: "weather in Dhaka", sent });
  assert.deepEqual(out.core, []);
  assert.deepEqual(out.context, []);
});

test("a memory whose updatedAt changed is chosen again; a full send ignores sent", () => {
  const memories = [
    mem("name", "Jubayer Khan", { importance: "always", updatedAt: 150 }),
    mem("city", "Lives in Dhaka", { updatedAt: 200 }),
  ];
  const sent = { name: 100, city: 200 };
  const changed = select({ memories, prompt: "weather in Dhaka", sent });
  assert.deepEqual(keys(changed.core), ["name"]);
  assert.deepEqual(changed.context, []);
  const full = select({ memories, prompt: "weather in Dhaka", sent, full: true });
  assert.deepEqual(keys(full.core), ["name"]);
  assert.deepEqual(keys(full.context), ["city"]);
});

// ── Unicode matching ──

test("Bengali memories match Bengali prompts", () => {
  const memories = [mem("shohor", "আমি ঢাকায় থাকি"), mem("khabar", "প্রিয় খাবার বিরিয়ানি")];
  const out = select({ memories, prompt: "ঢাকায় আজ আবহাওয়া কেমন?" });
  assert.deepEqual(keys(out.context), ["shohor"]);
});

test("Japanese memories match on shared bigrams, not on shared particles", () => {
  const memories = [mem("home", "東京に住んでいます"), mem("work", "大阪で働いています")];
  const out = select({ memories, prompt: "東京の天気を教えてください" });
  assert.deepEqual(keys(out.context), ["home"]);
  // Only verb endings in common: no match.
  assert.deepEqual(select({ memories, prompt: "音楽を聞いています" }).context, []);
});

// ── Robustness ──

test("selectMemories tolerates bad input and never throws", () => {
  const empty = { core: [], context: [], dropped: { core: [], context: [] } };
  assert.deepEqual(selectMemories(), empty);
  assert.deepEqual(selectMemories({ memories: null, prompt: "x", full: true, budget: BUDGET, now: NOW }), empty);
  const out = selectMemories({
    memories: [null, 5, { key: "", value: "x" }, { key: "k" }, mem("off", "disabled one", { enabled: false }), mem("ok", "fine value")],
    prompt: null,
    recentPrompts: "nope",
    sent: null,
    full: true,
    budget: null,
    now: "soon",
  });
  assert.deepEqual(keys(out.context), ["ok"]);
});

test("keys named like Object.prototype members are handled as plain keys", () => {
  const memories = [
    mem("constructor", "builds houses for a living", { updatedAt: 5 }),
    mem("__proto__", "prototype engineer", { updatedAt: 6 }),
    mem("tostring", "likes strings", { importance: "always", updatedAt: 7 }),
  ];
  // Nothing was sent: inherited members of `sent` must not count as "sent".
  const out = select({ memories, prompt: "houses and prototype work", sent: {} });
  assert.deepEqual(keys(out.core), ["tostring"]);
  assert.deepEqual(keys(out.context).sort(), ["__proto__", "constructor"]);
  // Sent for real, as own properties.
  const sent = JSON.parse('{"constructor":5,"__proto__":6,"tostring":7}');
  const again = select({ memories, prompt: "houses and prototype work", sent });
  assert.deepEqual(again.core, []);
  assert.deepEqual(again.context, []);
  assert.equal({}.polluted, undefined);
});

test("selectMemories does not change its inputs", () => {
  const memories = [mem("b", "second"), mem("a", "first", { importance: "always" })];
  const snapshot = JSON.stringify(memories);
  const sent = Object.freeze({});
  select({ memories: Object.freeze(memories.map(Object.freeze)), prompt: "first second", sent });
  assert.equal(JSON.stringify(memories), snapshot);
});
