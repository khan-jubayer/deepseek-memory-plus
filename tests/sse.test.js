import { test } from "node:test";
import assert from "node:assert/strict";
import { createStreamAssembler } from "../src/core/sse.js";

// The illustrative stream of docs/SITE-NOTES.md, verbatim.
const SITE_NOTES_STREAM = `event: ready
data: {"request_message_id":1,"response_message_id":2}

data: {"v":{"response":{"message_id":2,"parent_id":1,"role":"ASSISTANT","fragments":[],"status":"WIP"}}}

data: {"p":"response/fragments","o":"APPEND","v":[{"id":1,"type":"RESPONSE","content":"Hel"}]}

data: {"p":"response/fragments/-1/content","v":"lo"}

data: {"v":" there"}

data: {"p":"response","o":"BATCH","v":[{"p":"status","v":"FINISHED"}]}

event: finish
data: {}

event: close
data: {"click_behavior":"none"}

`;

const named = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const delta = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const FIRST = delta({ v: { response: { message_id: 2, fragments: [], status: "WIP" } } });
const FINISH = named("finish", {});

function run(text) {
  const assembler = createStreamAssembler();
  assembler.feed(text);
  return assembler.finish();
}

function runChunks(text, sizes) {
  const assembler = createStreamAssembler();
  let pos = 0;
  let i = 0;
  while (pos < text.length) {
    const size = sizes[i % sizes.length];
    assembler.feed(text.slice(pos, pos + size));
    pos += size;
    i += 1;
  }
  return assembler.finish();
}

// Small deterministic generator, so a failure can be reproduced.
function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function runRandom(text, seed, maxSize = 40) {
  const next = rng(seed);
  const assembler = createStreamAssembler();
  let pos = 0;
  while (pos < text.length) {
    const size = 1 + Math.floor(next() * maxSize);
    assembler.feed(text.slice(pos, pos + size));
    pos += size;
  }
  return assembler.finish();
}

// A stream shaped like the mock server's: THINK, then RESPONSE in small pieces.
function buildStream({ think = "", answer, pieceSize = 6 }) {
  const pieces = (text, size) => {
    const chars = Array.from(text);
    const out = [];
    for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(""));
    return out;
  };
  let out = named("ready", { request_message_id: 1, response_message_id: 2 });
  out += named("update_session", { updated_at: 1 });
  out += FIRST;
  let id = 0;
  if (think) {
    const parts = pieces(think, 9);
    id += 1;
    out += delta({ p: "response/fragments", o: "APPEND", v: [{ id, type: "THINK", content: parts[0] }] });
    out += delta({ p: "response/fragments/-1/content", v: parts[1] || "" });
    for (const part of parts.slice(2)) out += delta({ v: part });
    out += delta({ p: "response/fragments/-1/elapsed_secs", o: "SET", v: 1.5 });
  }
  const parts = pieces(answer, pieceSize);
  id += 1;
  out += delta({ p: "response/fragments", o: "APPEND", v: [{ id, type: "RESPONSE", content: parts[0] || "" }] });
  if (parts.length > 1) out += delta({ p: "response/fragments/-1/content", v: parts[1] });
  for (const part of parts.slice(2)) out += delta({ v: part });
  out += delta({ p: "response", o: "BATCH", v: [{ p: "status", v: "FINISHED" }, { p: "quasi_status", v: "FINISHED" }] });
  out += named("title", { content: "A title" });
  out += FINISH;
  out += named("close", { click_behavior: "none" });
  return out;
}

test("the SITE-NOTES stream in one piece gives the answer", () => {
  const result = run(SITE_NOTES_STREAM);
  assert.deepEqual(result, {
    ok: true,
    answer: "Hello there",
    thinking: "",
    finished: true,
    format: "patch",
    events: 8,
    errors: 0,
  });
});

test("the SITE-NOTES stream one character at a time gives the same result", () => {
  assert.deepEqual(runChunks(SITE_NOTES_STREAM, [1]), run(SITE_NOTES_STREAM));
});

test("the SITE-NOTES stream in random chunk sizes gives the same result", () => {
  const expected = run(SITE_NOTES_STREAM);
  for (let seed = 1; seed <= 300; seed += 1) {
    assert.deepEqual(runRandom(SITE_NOTES_STREAM, seed), expected, `seed ${seed}`);
  }
  for (const size of [2, 3, 5, 7, 11, 64, 1000]) {
    assert.deepEqual(runChunks(SITE_NOTES_STREAM, [size]), expected, `size ${size}`);
  }
});

test("a fresh assembler is empty and unknown", () => {
  const assembler = createStreamAssembler();
  assert.deepEqual(assembler.snapshot(), {
    ok: false,
    answer: "",
    thinking: "",
    finished: false,
    format: "unknown",
    events: 0,
    errors: 0,
  });
  assert.deepEqual(assembler.finish(), assembler.snapshot());
});

test("snapshot shows progress and only complete events", () => {
  const assembler = createStreamAssembler();
  assembler.feed(FIRST);
  assembler.feed(delta({ p: "response/fragments", o: "APPEND", v: [{ id: 1, type: "RESPONSE", content: "Hel" }] }));
  assert.equal(assembler.snapshot().answer, "Hel");
  assert.equal(assembler.snapshot().finished, false);
  // An event is applied when its blank line arrives, not before.
  assembler.feed('data: {"p":"response/fragments/-1/content","v":"lo"}\n');
  assert.equal(assembler.snapshot().answer, "Hel");
  assembler.feed("\n");
  assert.equal(assembler.snapshot().answer, "Hello");
  assembler.feed(FINISH);
  assert.equal(assembler.snapshot().finished, true);
});

test("path and op carry over from the previous event", () => {
  const result = run(
    FIRST +
      delta({ p: "response/fragments", o: "APPEND", v: [{ id: 1, type: "RESPONSE", content: "a" }] }) +
      // Only the path changes: still APPEND.
      delta({ p: "response/fragments/-1/content", v: "b" }) +
      // Neither is given.
      delta({ v: "c" }) +
      delta({ v: "d" }) +
      // Only the op changes: SET on the same path replaces the text.
      delta({ o: "SET", v: "X" }) +
      // And SET now carries over.
      delta({ v: "Y" }) +
      delta({ o: "APPEND", v: "Z" }),
  );
  assert.equal(result.answer, "YZ");
  assert.equal(result.errors, 0);
});

test("the op is SET and the path is empty before anything was said", () => {
  // No "o" and no "p" on the first delta: it replaces the whole message.
  const result = run(delta({ v: { response: { fragments: [{ type: "RESPONSE", content: "whole" }] } } }));
  assert.equal(result.answer, "whole");
  assert.equal(result.format, "patch");
});

test("BATCH applies each item with a fresh parser under the batch path", () => {
  const result = run(
    FIRST +
      delta({ p: "response/fragments", o: "APPEND", v: [{ id: 1, type: "RESPONSE", content: "one" }] }) +
      delta({
        p: "response",
        o: "BATCH",
        v: [
          // Fresh parser: SET, although the stream's op was APPEND.
          { p: "fragments/0/content", v: "two" },
          { p: "fragments/0/content", o: "APPEND", v: " three" },
          // Fresh again: this is SET, not the APPEND of the item before.
          { p: "status", v: "FINISHED" },
          { p: "fragments", o: "APPEND", v: [{ id: 2, type: "RESPONSE", content: "four" }] },
        ],
      }),
  );
  assert.equal(result.answer, "two three\nfour");
  assert.equal(result.errors, 0);
});

test("BATCH items may themselves be batches, and a batch at the root works", () => {
  const result = run(
    FIRST +
      delta({
        o: "BATCH",
        p: "",
        v: [
          {
            p: "response",
            o: "BATCH",
            v: [{ p: "fragments", o: "APPEND", v: [{ type: "RESPONSE", content: "nested" }] }],
          },
        ],
      }),
  );
  assert.equal(result.answer, "nested");
  assert.equal(result.errors, 0);
});

test("a BATCH whose value is not a list is counted and skipped", () => {
  const result = run(
    FIRST +
      delta({ p: "response/fragments", o: "APPEND", v: [{ type: "RESPONSE", content: "ok" }] }) +
      delta({ p: "response", o: "BATCH", v: "nope" }) +
      delta({ p: "response/fragments/-1/content", o: "APPEND", v: "!" }),
  );
  assert.equal(result.answer, "ok!");
  assert.equal(result.errors, 1);
});

test("negative indexes count from the end", () => {
  const result = run(
    delta({
      v: {
        response: {
          fragments: [
            { type: "RESPONSE", content: "a" },
            { type: "RESPONSE", content: "b" },
            { type: "RESPONSE", content: "c" },
          ],
        },
      },
    }) +
      delta({ p: "response/fragments/-1/content", o: "APPEND", v: "3" }) +
      delta({ p: "response/fragments/-2/content", v: "2" }) +
      delta({ p: "response/fragments/-3/content", o: "SET", v: "A" }) +
      delta({ p: "response/fragments/1/content", o: "APPEND", v: "!" }),
  );
  assert.equal(result.answer, "A\nb2!\nc3");
  assert.equal(result.errors, 0);
});

test("an index outside the array is an error, not a crash or a sparse array", () => {
  const result = run(
    FIRST +
      delta({ p: "response/fragments/-1/content", o: "APPEND", v: "x" }) +
      delta({ p: "response/fragments/5/content", o: "SET", v: "x" }) +
      delta({ p: "response/fragments/99999999", o: "SET", v: { type: "RESPONSE", content: "x" } }) +
      delta({ p: "response/fragments/abc", o: "SET", v: "x" }),
  );
  assert.equal(result.answer, "");
  assert.equal(result.errors, 4);
  assert.equal(result.format, "patch");
});

test("SET replaces an array element and a whole array", () => {
  const result = run(
    delta({ v: { response: { fragments: [{ type: "RESPONSE", content: "old" }] } } }) +
      delta({ p: "response/fragments/0", o: "SET", v: { type: "RESPONSE", content: "new" } }) +
      // Index === length appends.
      delta({ p: "response/fragments/1", v: { type: "RESPONSE", content: "tail" } }),
  );
  assert.equal(result.answer, "new\ntail");
  const replaced = run(
    delta({ v: { response: { fragments: [{ type: "RESPONSE", content: "old" }] } } }) +
      delta({ p: "response/fragments", v: [{ type: "TEMPLATE_RESPONSE", content: "all new" }] }),
  );
  assert.equal(replaced.answer, "all new");
});

test("APPEND with a list pushes, or splices at an index", () => {
  const result = run(
    FIRST +
      delta({
        p: "response/fragments",
        o: "APPEND",
        v: [
          { type: "RESPONSE", content: "a" },
          { type: "RESPONSE", content: "d" },
        ],
      }) +
      delta({
        p: "response/fragments/1",
        v: [
          { type: "RESPONSE", content: "b" },
          { type: "RESPONSE", content: "c" },
        ],
      }),
  );
  assert.equal(result.answer, "a\nb\nc\nd");
  assert.equal(result.errors, 0);
});

test("APPEND with a string starts a missing or null field", () => {
  const result = run(
    delta({ v: { response: { fragments: [{ type: "RESPONSE", content: null }, { type: "THINK" }] } } }) +
      delta({ p: "response/fragments/0/content", o: "APPEND", v: "from null" }) +
      delta({ p: "response/fragments/1/content", v: "from nothing" }),
  );
  assert.equal(result.answer, "from null");
  assert.equal(result.thinking, "from nothing");
  assert.equal(result.errors, 0);
});

test("APPEND that does not fit the target is counted and skipped", () => {
  const result = run(
    delta({ v: { response: { fragments: [{ type: "RESPONSE", content: "text", n: 1 }] } } }) +
      delta({ p: "response/fragments/0/n", o: "APPEND", v: "x" }) +
      delta({ p: "response/fragments/0/content", v: { a: 1 } }) +
      delta({ p: "response/fragments/0/content/deeper", v: "x" }),
  );
  assert.equal(result.answer, "text");
  assert.equal(result.errors, 3);
});

test("a THINK fragment followed by a RESPONSE fragment are kept apart", () => {
  const result = run(
    FIRST +
      delta({ p: "response/fragments", o: "APPEND", v: [{ id: 1, type: "THINK", content: "Let me " }] }) +
      delta({ p: "response/fragments/-1/content", v: "think" }) +
      delta({ v: "." }) +
      delta({ p: "response/fragments/-1/elapsed_secs", o: "SET", v: 1.5 }) +
      delta({ p: "response/fragments", o: "APPEND", v: [{ id: 2, type: "RESPONSE", content: "The " }] }) +
      delta({ p: "response/fragments/-1/content", v: "answer" }) +
      delta({ v: "." }) +
      FINISH,
  );
  assert.equal(result.thinking, "Let me think.");
  assert.equal(result.answer, "The answer.");
  assert.equal(result.errors, 0);
  assert.equal(result.finished, true);
});

test("only RESPONSE and TEMPLATE_RESPONSE make the answer, joined by a newline", () => {
  const fragments = [
    { type: "THINK", content: "t1" },
    { type: "SEARCH", content: "searching" },
    { type: "RESPONSE", content: "first" },
    { type: "TOOL_SEARCH", content: "tool" },
    { type: "TOOL_OPEN", content: "tool" },
    { type: "TOOL_FIND", content: "tool" },
    { type: "READ_LINK", content: "link" },
    { type: "FILE", content: "file" },
    { type: "TIP", content: "tip" },
    { type: "REQUEST", content: "the user's own text" },
    { type: "TEMPLATE_RESPONSE", content: "second" },
    { type: "THINK", content: "t2" },
    { type: "RESPONSE", content: 42 },
    { type: "RESPONSE" },
    null,
    "junk",
    { type: "RESPONSE", content: "third" },
  ];
  const result = run(delta({ v: { response: { fragments } } }));
  assert.equal(result.answer, "first\nsecond\nthird");
  assert.equal(result.thinking, "t1\nt2");
});

test("a stream that ends without finish still returns the answer", () => {
  const text = SITE_NOTES_STREAM.slice(0, SITE_NOTES_STREAM.indexOf("event: finish"));
  const result = run(text);
  assert.equal(result.answer, "Hello there");
  assert.equal(result.finished, false);
  assert.equal(result.ok, true);
});

test("a stream cut in the middle of an event keeps what was complete", () => {
  const cut = SITE_NOTES_STREAM.indexOf('data: {"v":" there"}') + 12;
  const result = run(SITE_NOTES_STREAM.slice(0, cut));
  assert.equal(result.answer, "Hello");
  assert.equal(result.finished, false);
  assert.equal(result.errors, 1);
});

test("the last event is used even without its closing blank line", () => {
  const assembler = createStreamAssembler();
  assembler.feed(FIRST);
  assembler.feed('data: {"p":"response/fragments","o":"APPEND","v":[{"type":"RESPONSE","content":"tail"}]}');
  assert.equal(assembler.snapshot().answer, "");
  assert.equal(assembler.finish().answer, "tail");
  const second = createStreamAssembler();
  second.feed(`${FIRST}event: finish\ndata: {}`);
  assert.equal(second.finish().finished, true);
});

test("finish is final: later text is ignored and the result is stable", () => {
  const assembler = createStreamAssembler();
  assembler.feed(SITE_NOTES_STREAM);
  const first = assembler.finish();
  assembler.feed(delta({ p: "response/fragments/-1/content", o: "APPEND", v: " more" }));
  assert.deepEqual(assembler.finish(), first);
  assert.deepEqual(assembler.snapshot(), first);
});

test("garbage lines and broken events are counted and skipped", () => {
  const result = run(
    "this is not an event stream line\n" +
      "<html>502 Bad Gateway</html>\n\n" +
      FIRST +
      "data: {not json}\n\n" +
      'data: "a string"\n\n' +
      "data: [1,2]\n\n" +
      "data: 17\n\n" +
      "data: null\n\n" +
      "data: {}\n\n" +
      'data: {"p":5,"v":"x"}\n\n' +
      'data: {"o":"NOPE","v":"x"}\n\n' +
      delta({ p: "response/fragments", o: "APPEND", v: [{ type: "RESPONSE", content: "still " }] }) +
      "\u0000\u0001�\n" +
      delta({ p: "response/fragments/-1/content", v: "works" }) +
      FINISH,
  );
  assert.equal(result.answer, "still works");
  assert.equal(result.errors, 11);
  assert.equal(result.ok, true);
  assert.equal(result.finished, true);
});

test("a rejected delta does not change the carried path or op wrongly", () => {
  const result = run(
    FIRST +
      delta({ p: "response/fragments", o: "APPEND", v: [{ type: "RESPONSE", content: "a" }] }) +
      delta({ p: "response/fragments/-1/content", v: "b" }) +
      "data: {broken\n\n" +
      delta({ v: "c" }),
  );
  assert.equal(result.answer, "abc");
  assert.equal(result.errors, 1);
});

test("comments, id and retry fields, a BOM and a 'message' event name are fine", () => {
  const result = run(
    "﻿: keep-alive\n" +
      "retry: 3000\n" +
      "id: 7\n" +
      FIRST +
      ": another comment\n\n" +
      `event: message\n${delta({ p: "response/fragments", o: "APPEND", v: [{ type: "RESPONSE", content: "hi" }] })}` +
      // No space after the colon, and a JSON document over two data lines.
      'data:{"p":"response/fragments/-1/content",\ndata:"v":"!"}\n\n',
  );
  assert.equal(result.answer, "hi!");
  assert.equal(result.errors, 0);
});

test("named events do not touch the message, whatever they carry", () => {
  const result = run(
    FIRST +
      delta({ p: "response/fragments", o: "APPEND", v: [{ type: "RESPONSE", content: "kept" }] }) +
      named("title", { content: "New title" }) +
      named("update_session", { updated_at: 5 }) +
      named("hint", { p: "response/fragments/-1/content", o: "SET", v: "overwritten" }) +
      "event: toast\ndata: not json at all\n\n" +
      "event: debug\n\n" +
      named("some_future_event", { v: { response: {} } }) +
      delta({ p: "response/fragments/-1/content", v: "!" }),
  );
  assert.equal(result.answer, "kept!");
  assert.equal(result.errors, 0);
  assert.equal(result.events, 9);
  assert.equal(result.finished, false);
});

test("CRLF and bare CR line endings give the same result, however they are cut", () => {
  const expected = run(SITE_NOTES_STREAM);
  const crlf = SITE_NOTES_STREAM.replace(/\n/g, "\r\n");
  const cr = SITE_NOTES_STREAM.replace(/\n/g, "\r");
  assert.deepEqual(run(crlf), expected);
  assert.deepEqual(run(cr), expected);
  // One character at a time splits every \r from its \n.
  assert.deepEqual(runChunks(crlf, [1]), expected);
  assert.deepEqual(runChunks(cr, [1]), expected);
  for (let seed = 1; seed <= 200; seed += 1) {
    assert.deepEqual(runRandom(crlf, seed, 12), expected, `crlf seed ${seed}`);
    assert.deepEqual(runRandom(cr, seed, 12), expected, `cr seed ${seed}`);
  }
});

test("a chunk that ends on \\r waits for a possible \\n", () => {
  const assembler = createStreamAssembler();
  assembler.feed(FIRST);
  assembler.feed('data: {"p":"response/fragments","o":"APPEND","v":[{"type":"RESPONSE","content":"x"}]}\r');
  assembler.feed("\n\r");
  // Only one line break has certainly ended so far.
  assert.equal(assembler.snapshot().answer, "");
  assembler.feed("\n");
  assert.equal(assembler.snapshot().answer, "x");
  assert.equal(assembler.snapshot().errors, 0);
});

test("a save block split across many deltas is rebuilt exactly", () => {
  const save = '```dsm-save\n{"dsm":"abc123def456","save":[{"key":"user_name","value":"জুবায়ের 😀 \\"J\\"","importance":"always"}]}\n```';
  const answer = `Nice to meet you!\n\nLine two with "quotes", a \\ backslash and <b>html</b>.\n\n${save}`;
  for (const pieceSize of [1, 2, 3, 6, 50]) {
    const stream = buildStream({ think: "The user told me their name. I should save it.", answer, pieceSize });
    const expected = run(stream);
    assert.equal(expected.answer, answer, `piece ${pieceSize}`);
    assert.equal(expected.thinking, "The user told me their name. I should save it.");
    assert.equal(expected.errors, 0);
    assert.equal(expected.finished, true);
    assert.deepEqual(runChunks(stream, [1]), expected);
    for (let seed = 1; seed <= 40; seed += 1) {
      assert.deepEqual(runRandom(stream, seed, 30), expected, `piece ${pieceSize} seed ${seed}`);
    }
  }
});

test("legacy shape: a string at response.content", () => {
  const stream =
    named("ready", { request_message_id: 1, response_message_id: 2 }) +
    delta({ v: { response: { message_id: 2, content: "", thinking_content: null, status: "WIP" } } }) +
    delta({ p: "response/thinking_content", o: "APPEND", v: "hm" }) +
    delta({ v: "m" }) +
    delta({ p: "response/content", o: "APPEND", v: "Hello" }) +
    delta({ v: " old" }) +
    delta({ v: " shape" }) +
    delta({ p: "response/status", o: "SET", v: "FINISHED" }) +
    FINISH;
  const result = run(stream);
  assert.deepEqual(result, {
    ok: true,
    answer: "Hello old shape",
    thinking: "hmm",
    finished: true,
    format: "legacy",
    events: 9,
    errors: 0,
  });
  assert.deepEqual(runChunks(stream, [1]), result);
});

test("legacy shape: response.content appends without a first message", () => {
  const result = run(delta({ p: "response/content", o: "APPEND", v: "resumed " }) + delta({ v: "text" }));
  assert.equal(result.answer, "resumed text");
  assert.equal(result.format, "legacy");
  assert.equal(result.errors, 0);
});

test("legacy shape: choices with delta.content", () => {
  const stream =
    'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n' +
    'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n' +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
    'data: {"choices":[null,{"delta":null},{"delta":{"content":7}}]}\n\n' +
    "data: [DONE]\n\n";
  const result = run(stream);
  assert.deepEqual(result, {
    ok: true,
    answer: "Hello",
    thinking: "thinking",
    finished: true,
    format: "legacy",
    events: 7,
    errors: 0,
  });
  assert.deepEqual(runChunks(stream, [3]), result);
});

test("a stream with no message at all is unknown and not ok", () => {
  const result = run(named("ready", { request_message_id: 1 }) + FINISH + named("close", {}));
  assert.equal(result.ok, false);
  assert.equal(result.format, "unknown");
  assert.equal(result.answer, "");
  assert.equal(result.finished, true);
  const json = run('{"code":40003,"msg":"Authorization Failed","data":null}');
  assert.equal(json.ok, false);
  assert.equal(json.format, "unknown");
  assert.equal(json.errors, 1);
});

test("paths cannot reach or change prototypes", () => {
  const evil = [
    { p: "__proto__/polluted", o: "SET", v: "yes" },
    { p: "response/__proto__/polluted", o: "SET", v: "yes" },
    { p: "response/constructor/prototype/polluted", o: "SET", v: "yes" },
    { p: "response/fragments/constructor/prototype/polluted", o: "SET", v: "yes" },
    { p: "response/fragments/__proto__/polluted", o: "SET", v: "yes" },
    { p: "response/fragments/0/content/__proto__/polluted", o: "SET", v: "yes" },
    { p: "response/prototype", o: "SET", v: "yes" },
    { p: "response", o: "BATCH", v: [{ p: "__proto__/polluted", v: "yes" }] },
    { p: "__proto__", o: "BATCH", v: [{ p: "polluted", v: "yes" }] },
    { p: "response/fragments/0/toString", o: "APPEND", v: "x" },
    { p: "response/fragments/length", o: "SET", v: 0 },
    { p: "response/fragments/push", o: "SET", v: "x" },
  ];
  let stream = delta({ v: { response: { fragments: [{ type: "RESPONSE", content: "safe" }] } } });
  for (const item of evil) stream += delta(item);
  stream += delta({ p: "response/fragments/0/content", o: "APPEND", v: "!" });
  const result = run(stream);
  assert.equal(result.answer, "safe!");
  assert.equal({}.polluted, undefined);
  assert.equal([].polluted, undefined);
  assert.equal("".polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(typeof Object.prototype.toString, "function");
  assert.equal(typeof Array.prototype.push, "function");
  assert.ok(result.errors >= 10, `errors ${result.errors}`);
});

test("a message that carries its own __proto__ key is harmless", () => {
  const result = run(
    'data: {"v":{"__proto__":{"polluted":"yes"},"response":{"__proto__":{"fragments":[{"type":"RESPONSE","content":"fake"}]}}}}\n\n',
  );
  assert.equal({}.polluted, undefined);
  assert.equal(result.answer, "");
  assert.equal(result.format, "unknown");
});

test("the first delta must be an object; other root values are rejected", () => {
  const result = run(delta({ v: "text" }) + delta({ v: [1] }) + delta({ v: null }) + delta({ o: "APPEND", v: "x" }));
  assert.equal(result.errors, 4);
  assert.equal(result.format, "unknown");
});

test("non-string input to feed is ignored without throwing", () => {
  const assembler = createStreamAssembler();
  assembler.feed(undefined);
  assembler.feed(null);
  assembler.feed("");
  assert.equal(assembler.snapshot().errors, 0);
  assembler.feed(42);
  assembler.feed({ text: "x" });
  assert.equal(assembler.snapshot().errors, 2);
  assembler.feed(SITE_NOTES_STREAM);
  assert.equal(assembler.finish().answer, "Hello there");
});

test("assembled text is capped at a few MB", () => {
  const assembler = createStreamAssembler();
  assembler.feed(FIRST);
  assembler.feed(delta({ p: "response/fragments", o: "APPEND", v: [{ type: "RESPONSE", content: "" }] }));
  const piece = "x".repeat(100_000);
  assembler.feed(delta({ p: "response/fragments/-1/content", o: "APPEND", v: piece }));
  for (let i = 0; i < 99; i += 1) assembler.feed(delta({ v: piece }));
  assembler.feed(FINISH);
  const result = assembler.finish();
  assert.ok(result.answer.length >= 1_000_000, "normal long answers are kept");
  assert.ok(result.answer.length <= 8 * 1024 * 1024, `length ${result.answer.length}`);
  assert.ok(result.answer.length < 100 * piece.length, "the cap was applied");
  assert.equal(result.ok, false);
  assert.equal(result.finished, true);
  assert.ok(result.errors >= 1);
});

test("one endless line is dropped and the stream goes on", () => {
  const assembler = createStreamAssembler();
  assembler.feed(FIRST);
  assembler.feed("data: ");
  const junk = "y".repeat(1_000_000);
  for (let i = 0; i < 6; i += 1) assembler.feed(junk);
  assembler.feed("\n\n");
  assembler.feed(delta({ p: "response/fragments", o: "APPEND", v: [{ type: "RESPONSE", content: "after" }] }));
  const result = assembler.finish();
  assert.equal(result.answer, "after");
  assert.equal(result.errors, 1);
});

test("a deeply nested BATCH is refused instead of recursing without limit", () => {
  let nested = { p: "status", v: "X" };
  for (let i = 0; i < 2000; i += 1) nested = { p: "", o: "BATCH", v: [nested] };
  const result = run(FIRST + delta(nested) + delta({ p: "response/fragments", o: "APPEND", v: [{ type: "RESPONSE", content: "fine" }] }));
  assert.equal(result.answer, "fine");
  assert.ok(result.errors >= 1);
});
