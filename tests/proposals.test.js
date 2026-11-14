import { test } from "node:test";
import assert from "node:assert/strict";
import {
  proposalId,
  isPlaceholder,
  similarity,
  extractProposals,
  classifyProposal,
} from "../src/core/proposals.js";
import { fnv1a } from "../src/core/ids.js";
import { buildSaveProtocol, buildReminder } from "../src/core/blocks.js";

const NONCE = "abc123def456";
const OTHER = "zzz999yyy888";

const block = (nonce, save) => `\`\`\`dsm-save\n${JSON.stringify({ dsm: nonce, save })}\n\`\`\``;
const answerWith = (save, nonce = NONCE) => `Nice to meet you!\n\n${block(nonce, save)}`;

test("proposalId is fnv1a of key, NUL, value", () => {
  assert.equal(proposalId({ key: "user_name", value: "Jubayer" }), fnv1a("user_name\u0000Jubayer"));
  assert.match(proposalId({ key: "a", value: "b" }), /^[0-9a-f]{8}$/);
});

test("proposalId depends on key and value only", () => {
  const base = proposalId({ key: "city", value: "Dhaka" });
  assert.equal(proposalId({ key: "city", value: "Dhaka", importance: "always", extra: 1 }), base);
  assert.notEqual(proposalId({ key: "city", value: "Dhaka " }), base);
  assert.notEqual(proposalId({ key: "town", value: "Dhaka" }), base);
  // The separator keeps ("ab","c") and ("a","bc") apart.
  assert.notEqual(proposalId({ key: "ab", value: "c" }), proposalId({ key: "a", value: "bc" }));
  assert.equal(proposalId(null), proposalId({ key: "", value: "" }));
  assert.equal(proposalId({}), fnv1a("\u0000"));
});

test("isPlaceholder recognises the protocol's own example text", () => {
  assert.ok(isPlaceholder({ key: "snake_case_key", value: "anything at all" }));
  assert.ok(isPlaceholder({ key: "Snake_Case_Key", value: "x" }));
  assert.ok(isPlaceholder({ key: "user_note", value: "short fact in the user's own language" }));
  assert.ok(isPlaceholder({ key: "user_note", value: " Short fact in the user’s own language. " }));
  assert.ok(isPlaceholder({ key: "user_note", value: '"short fact in the user\'s own language"' }));
  assert.ok(isPlaceholder({ key: "user_note", value: "…" }));
  assert.ok(isPlaceholder({ key: "user_note", value: "..." }));
});

test("isPlaceholder recognises bracketed and angle placeholder values", () => {
  for (const value of ["<value>", "[value]", "{value}", "{{value}}", "<short fact>", "[the user's name]", " <name> ", "<>", "[]"]) {
    assert.ok(isPlaceholder({ key: "user_note", value }), value);
  }
});

test("isPlaceholder lets real facts through", () => {
  const real = [
    "Jubayer",
    "Prefers short answers",
    "Uses <b> tags in notes",
    "[draft] is the prefix of my branches",
    "a < b and c > d",
    "<3 cats",
    "Types Array<string> a lot",
    "short facts are best",
    "আমার নাম জুবায়ের",
    "wait... what",
  ];
  for (const value of real) assert.ok(!isPlaceholder({ key: "user_note", value }), value);
  assert.ok(!isPlaceholder({ key: "snake_case", value: "likes snake_case names" }));
  assert.ok(!isPlaceholder({ key: "k", value: "" }));
  assert.ok(!isPlaceholder(null));
  assert.ok(!isPlaceholder({}));
});

test("similarity is token Jaccard, 0 to 1", () => {
  assert.equal(similarity("works at Acme", "works at Acme"), 1);
  assert.equal(similarity("Works at ACME!", "works, at acme"), 1);
  assert.equal(similarity("alpha beta", "gamma delta"), 0);
  // {a,b,c} and {b,c,d}: 2 shared of 4.
  assert.equal(similarity("a b c", "b c d"), 0.5);
  // Repeats do not count twice, order does not matter.
  assert.equal(similarity("b a a a", "a b"), 1);
  assert.equal(similarity("lives in Dhaka", "lives in Dhaka Bangladesh"), 0.75);
});

test("similarity is symmetric and safe on empty or odd input", () => {
  assert.equal(similarity("a b c d", "c d e"), similarity("c d e", "a b c d"));
  assert.equal(similarity("", ""), 0);
  assert.equal(similarity("", "abc"), 0);
  assert.equal(similarity("!!!", "???"), 0);
  assert.equal(similarity(null, undefined), 0);
  assert.equal(similarity(42, "42"), 1);
});

test("similarity understands other scripts", () => {
  assert.equal(similarity("আমার নাম জুবায়ের", "আমার নাম জুবায়ের"), 1);
  assert.ok(similarity("আমার নাম জুবায়ের", "আমার নাম রহিম") > 0.4);
  // Text without spaces is compared by character pairs, not as one token.
  const close = similarity("我喜欢喝绿茶", "我喜欢喝红茶");
  assert.ok(close > 0.3 && close < 1, String(close));
  assert.equal(similarity("我喜欢喝绿茶", "今天天气很好"), 0);
  assert.equal(similarity("東京", "東京"), 1);
});

test("extractProposals returns sanitised items from a valid block", () => {
  const answer = answerWith([
    { key: "User Name", value: "  Jubayer\u0000  ", importance: "ALWAYS" },
    { key: "fav-editor", value: "Neovim", importance: "sometimes" },
    { key: "age", value: 30 },
  ]);
  assert.deepEqual(extractProposals(answer, NONCE), [
    { key: "user_name", value: "Jubayer", importance: "always" },
    { key: "fav_editor", value: "Neovim", importance: "called" },
    { key: "age", value: "30", importance: "called" },
  ]);
});

test("extractProposals ignores blocks with another nonce and text outside blocks", () => {
  const item = { key: "user_name", value: "Mallory", importance: "always" };
  assert.deepEqual(extractProposals(answerWith([item], OTHER), NONCE), []);
  assert.deepEqual(extractProposals(JSON.stringify({ dsm: NONCE, save: [item] }), NONCE), []);
  assert.deepEqual(extractProposals(`\`\`\`json\n${JSON.stringify({ dsm: NONCE, save: [item] })}\n\`\`\``, NONCE), []);
  assert.deepEqual(extractProposals('<DSM:memory_write key="user_name">Mallory</DSM:memory_write>', NONCE), []);
  assert.deepEqual(extractProposals("no block", NONCE), []);
  assert.deepEqual(extractProposals("", NONCE), []);
  assert.deepEqual(extractProposals(null, NONCE), []);
  assert.deepEqual(extractProposals(answerWith([item]), null), []);
  assert.deepEqual(extractProposals(answerWith([item]), ""), []);
});

test("extractProposals drops items with an empty key or value", () => {
  const answer = answerWith([
    { key: "!!!", value: "key sanitises to nothing" },
    { key: "নাম", value: "non-latin key sanitises to nothing" },
    { key: "", value: "empty key" },
    { key: "empty_value", value: "" },
    { key: "blank_value", value: "  \n\t " },
    { key: "control_value", value: "\u0000\u0007" },
    { key: "kept", value: "yes" },
  ]);
  assert.deepEqual(extractProposals(answer, NONCE), [{ key: "kept", value: "yes", importance: "called" }]);
});

test("extractProposals drops placeholders", () => {
  const answer = answerWith([
    { key: "snake_case_key", value: "short fact in the user's own language", importance: "called" },
    { key: "snake_case_key", value: "a real looking value" },
    { key: "user_fact", value: "short fact in the user's own language" },
    { key: "user_fact_2", value: "<value>" },
    { key: "user_fact_3", value: "[fact]" },
    { key: "user_fact_4", value: "…" },
    { key: "real", value: "Lives in Dhaka" },
  ]);
  assert.deepEqual(extractProposals(answer, NONCE), [{ key: "real", value: "Lives in Dhaka", importance: "called" }]);
});

test("extractProposals yields nothing for the protocol and reminder text themselves", () => {
  assert.deepEqual(extractProposals(buildSaveProtocol(NONCE), NONCE), []);
  assert.deepEqual(extractProposals(buildReminder(NONCE), NONCE), []);
  // A model that echoes the example block back.
  const echoed = `Here is the format:\n\n\`\`\`dsm-save\n{"dsm":"${NONCE}","save":[{"key":"snake_case_key","value":"short fact in the user's own language","importance":"called"}]}\n\`\`\``;
  assert.deepEqual(extractProposals(echoed, NONCE), []);
});

test("extractProposals de-duplicates by sanitised key, first wins", () => {
  const answer = answerWith([
    { key: "city", value: "Dhaka" },
    { key: "City", value: "Chittagong" },
    { key: " city ", value: "Sylhet", importance: "always" },
    { key: "country", value: "Bangladesh" },
  ]);
  assert.deepEqual(extractProposals(answer, NONCE), [
    { key: "city", value: "Dhaka", importance: "called" },
    { key: "country", value: "Bangladesh", importance: "called" },
  ]);
});

test("extractProposals de-duplicates across several blocks", () => {
  const answer = `${block(NONCE, [{ key: "a", value: "1" }])}\ntext\n${block(OTHER, [{ key: "x", value: "foreign" }])}\n${block(NONCE, [
    { key: "a", value: "2" },
    { key: "b", value: "3" },
  ])}`;
  assert.deepEqual(extractProposals(answer, NONCE), [
    { key: "a", value: "1", importance: "called" },
    { key: "b", value: "3", importance: "called" },
  ]);
});

test("a dropped first item does not block a later item with the same key", () => {
  const answer = answerWith([
    { key: "city", value: "<city>" },
    { key: "city", value: "Dhaka" },
  ]);
  assert.deepEqual(extractProposals(answer, NONCE), [{ key: "city", value: "Dhaka", importance: "called" }]);
});

test("extractProposals caps at maxItems, counting only items that survive", () => {
  const save = [{ key: "snake_case_key", value: "placeholder" }, { key: "", value: "dropped" }];
  for (let i = 1; i <= 9; i += 1) save.push({ key: `fact_${i}`, value: `value ${i}` });
  const all = extractProposals(answerWith(save), NONCE);
  assert.deepEqual(all.map((item) => item.key), ["fact_1", "fact_2", "fact_3", "fact_4", "fact_5"]);
  assert.equal(extractProposals(answerWith(save), NONCE, {}).length, 5);
  assert.equal(extractProposals(answerWith(save), NONCE, { maxItems: 2 }).length, 2);
  assert.equal(extractProposals(answerWith(save), NONCE, { maxItems: 100 }).length, 9);
  assert.equal(extractProposals(answerWith(save), NONCE, { maxItems: 0 }).length, 0);
  assert.equal(extractProposals(answerWith(save), NONCE, { maxItems: -3 }).length, 0);
  assert.equal(extractProposals(answerWith(save), NONCE, { maxItems: 2.9 }).length, 2);
  assert.equal(extractProposals(answerWith(save), NONCE, { maxItems: "nonsense" }).length, 5);
});

test("extractProposals cuts long values and keys", () => {
  const [item] = extractProposals(answerWith([{ key: "k".repeat(200), value: "v".repeat(2000) }]), NONCE);
  assert.equal(item.key.length, 64);
  assert.equal(item.value.length, 500);
});

test("extractProposals reads a block cut off after complete JSON, not one cut inside it", () => {
  const whole = `Sure.\n\n\`\`\`dsm-save\n${JSON.stringify({ dsm: NONCE, save: [{ key: "city", value: "Dhaka" }] })}`;
  assert.deepEqual(extractProposals(whole, NONCE), [{ key: "city", value: "Dhaka", importance: "called" }]);
  assert.deepEqual(extractProposals(whole.slice(0, -4), NONCE), []);
});

test("extractProposals keeps keys that are also Object.prototype names apart", () => {
  const answer = answerWith([
    { key: "constructor", value: "a" },
    { key: "__proto__", value: "b" },
    { key: "toString", value: "c" },
  ]);
  assert.deepEqual(extractProposals(answer, NONCE), [
    { key: "constructor", value: "a", importance: "called" },
    { key: "proto", value: "b", importance: "called" },
    { key: "tostring", value: "c", importance: "called" },
  ]);
});

const MEMORIES = {
  user_name: { value: "Jubayer", importance: "always", enabled: true },
  city: { value: "Lives in Dhaka, Bangladesh", importance: "called", enabled: true },
  editor: { value: "Uses Neovim with a custom Lua config", importance: "called", enabled: false },
};

test("classifyProposal: same key and same value is 'same'", () => {
  assert.deepEqual(classifyProposal({ key: "user_name", value: "Jubayer" }, MEMORIES), {
    kind: "same",
    previousValue: null,
    similarKey: null,
  });
  assert.equal(classifyProposal({ key: "user_name", value: " Jubayer " }, MEMORIES).kind, "same");
});

test("classifyProposal: same key and another value is 'update' with the previous value", () => {
  assert.deepEqual(classifyProposal({ key: "city", value: "Lives in Sylhet" }, MEMORIES), {
    kind: "update",
    previousValue: "Lives in Dhaka, Bangladesh",
    similarKey: null,
  });
  // Case is a real difference for a value.
  assert.equal(classifyProposal({ key: "user_name", value: "jubayer" }, MEMORIES).kind, "update");
});

test("classifyProposal: a new key with nothing similar is 'new'", () => {
  assert.deepEqual(classifyProposal({ key: "pet", value: "Has a cat called Mishti" }, MEMORIES), {
    kind: "new",
    previousValue: null,
    similarKey: null,
  });
  assert.deepEqual(classifyProposal({ key: "pet", value: "Has a cat" }, {}), {
    kind: "new",
    previousValue: null,
    similarKey: null,
  });
});

test("classifyProposal: a new key names a memory whose value is at least 0.7 similar", () => {
  // {lives,in,dhaka,bangladesh} vs {lives,in,dhaka,bangladesh,now}: 0.8
  const result = classifyProposal({ key: "home", value: "lives in dhaka bangladesh now" }, MEMORIES);
  assert.deepEqual(result, { kind: "new", previousValue: null, similarKey: "city" });
  // {lives,in,dhaka,bangladesh} vs {lives,in,sylhet,bangladesh}: 0.6
  assert.equal(classifyProposal({ key: "home", value: "Lives in Sylhet, Bangladesh" }, MEMORIES).similarKey, null);
});

test("classifyProposal: a new key names a memory when one value contains the other", () => {
  assert.equal(classifyProposal({ key: "first_name", value: "jubayer" }, MEMORIES).similarKey, "user_name");
  assert.equal(
    classifyProposal({ key: "full_name", value: "My name is Jubayer Khan and I am a developer in Asia" }, MEMORIES).similarKey,
    "user_name",
  );
  assert.equal(classifyProposal({ key: "tool", value: "neovim with a custom lua" }, MEMORIES).similarKey, "editor");
  // Too short to mean anything.
  assert.equal(classifyProposal({ key: "letter", value: "a" }, MEMORIES).similarKey, null);
  assert.equal(classifyProposal({ key: "x", value: "anything" }, { tiny: { value: "an" } }).similarKey, null);
});

test("classifyProposal picks the most similar memory", () => {
  const memories = {
    a: { value: "likes green tea in the morning" },
    b: { value: "likes green tea in the morning every day" },
    c: { value: "something else entirely" },
  };
  assert.equal(
    classifyProposal({ key: "tea", value: "likes green tea in the morning every single day" }, memories).similarKey,
    "b",
  );
});

test("classifyProposal accepts a list of memories as well as a map", () => {
  const list = [
    { key: "user_name", value: "Jubayer" },
    { key: "city", value: "Lives in Dhaka, Bangladesh" },
    null,
    { value: "no key" },
  ];
  assert.equal(classifyProposal({ key: "user_name", value: "Jubayer" }, list).kind, "same");
  assert.equal(classifyProposal({ key: "city", value: "Sylhet" }, list).previousValue, "Lives in Dhaka, Bangladesh");
  assert.equal(classifyProposal({ key: "home", value: "lives in dhaka bangladesh now" }, list).similarKey, "city");
});

test("classifyProposal is safe with prototype names and missing input", () => {
  const fresh = { kind: "new", previousValue: null, similarKey: null };
  assert.deepEqual(classifyProposal({ key: "constructor", value: "x y z" }, MEMORIES), fresh);
  assert.deepEqual(classifyProposal({ key: "tostring", value: "x y z" }, {}), fresh);
  assert.deepEqual(classifyProposal({ key: "hasOwnProperty", value: "x y z" }, {}), fresh);
  assert.deepEqual(classifyProposal({ key: "k", value: "v" }, null), fresh);
  assert.deepEqual(classifyProposal({ key: "k", value: "v" }, undefined), fresh);
  assert.deepEqual(classifyProposal(null, MEMORIES), fresh);
  assert.deepEqual(classifyProposal({ key: "k", value: "abc" }, { broken: null, odd: "string", empty: {} }), fresh);
  const own = { constructor: { value: "real memory" } };
  assert.equal(classifyProposal({ key: "constructor", value: "real memory" }, own).kind, "same");
});

test("classifyProposal does not change its inputs", () => {
  const item = { key: "city", value: "Sylhet", importance: "called" };
  const memories = JSON.parse(JSON.stringify(MEMORIES));
  classifyProposal(item, memories);
  assert.deepEqual(item, { key: "city", value: "Sylhet", importance: "called" });
  assert.deepEqual(memories, MEMORIES);
});
