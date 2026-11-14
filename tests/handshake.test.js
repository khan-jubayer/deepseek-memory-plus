import { test } from "node:test";
import assert from "node:assert/strict";
import { startHandshake, HANDSHAKE_EVENT } from "../src/core/handshake.js";

/** Record every dsm:hs detail seen on a target. */
function spy(target) {
  const seen = [];
  target.addEventListener(HANDSHAKE_EVENT, (event) => seen.push(event.detail));
  return seen;
}

function announce(target, msg) {
  const detail = typeof msg === "string" ? msg : JSON.stringify(msg);
  target.dispatchEvent(new CustomEvent(HANDSHAKE_EVENT, { detail }));
}

function side(target, role, extra = {}) {
  const calls = [];
  const handle = startHandshake({ role, target, onReady: (channel) => calls.push(channel), ...extra });
  return { calls, handle };
}

test("both orders give both sides the same channel, exactly once", () => {
  for (const order of [
    ["page", "content"],
    ["content", "page"],
  ]) {
    const target = new EventTarget();
    const first = side(target, order[0]);
    assert.deepEqual(first.calls, []);
    const second = side(target, order[1]);
    assert.equal(first.calls.length, 1, order.join(" then "));
    assert.equal(second.calls.length, 1, order.join(" then "));
    assert.equal(first.calls[0], second.calls[0]);
    assert.match(first.calls[0], /^dsm:[a-z0-9]{32}$/);
  }
});

test("the channel is dsm: + page half + content half", () => {
  const target = new EventTarget();
  const seen = spy(target);
  const page = side(target, "page");
  const content = side(target, "content");
  const halves = {};
  for (const detail of seen) {
    const msg = JSON.parse(detail);
    halves[msg.role] = msg.half;
  }
  assert.equal(page.calls[0], "dsm:" + halves.page + halves.content);
  assert.equal(content.calls[0], page.calls[0]);
});

test("the wire format is JSON { role, half, ack } and only one ack is sent", () => {
  const target = new EventTarget();
  const seen = spy(target);
  side(target, "page");
  side(target, "content");
  const msgs = seen.map((detail) => JSON.parse(detail));
  assert.deepEqual(
    msgs.map((m) => [m.role, m.ack]),
    [
      ["page", false],
      ["content", false],
      ["page", true],
    ],
  );
  for (const m of msgs) assert.deepEqual(Object.keys(m).sort(), ["ack", "half", "role"]);
});

test("the content side is ready before the page side, in both orders", () => {
  for (const order of [
    ["page", "content"],
    ["content", "page"],
  ]) {
    const target = new EventTarget();
    const log = [];
    for (const role of order) startHandshake({ role, target, onReady: () => log.push(role) });
    assert.deepEqual(log, ["content", "page"], order.join(" then "));
    
  }
});

test("random is used for the half and is Math.random-compatible", () => {
  const target = new EventTarget();
  const page = side(target, "page", { random: () => 0 });
  const content = side(target, "content", { random: () => 0.999 });
  assert.equal(page.calls[0], "dsm:" + "a".repeat(16) + "9".repeat(16));
  assert.equal(content.calls[0], page.calls[0]);
});

test("default halves differ between runs", () => {
  const channels = new Set();
  for (let i = 0; i < 20; i += 1) {
    const target = new EventTarget();
    const page = side(target, "page");
    side(target, "content");
    channels.add(page.calls[0]);
  }
  assert.equal(channels.size, 20);
});

test("own announcements and malformed details are ignored", () => {
  const target = new EventTarget();
  const seen = spy(target);
  const page = side(target, "page");
  const half = "b".repeat(16);
  announce(target, { role: "page", half, ack: false }); // same role
  announce(target, "not json");
  announce(target, "null");
  announce(target, "[]");
  announce(target, { role: "content", ack: false }); // no half
  announce(target, { role: "content", half: 5, ack: false });
  announce(target, { role: "content", half: "short", ack: false });
  announce(target, { role: "content", half: "has space and CAPS!", ack: false });
  announce(target, { role: "admin", half, ack: false });
  announce(target, { role: "content", half }); // no ack flag
  target.dispatchEvent(new CustomEvent(HANDSHAKE_EVENT, { detail: { role: "content", half, ack: false } }));
  target.dispatchEvent(new Event(HANDSHAKE_EVENT));
  assert.deepEqual(page.calls, []);
  // Nothing was answered: the only page message on the wire is the first announcement.
  assert.equal(seen.filter((d) => typeof d === "string" && d.includes('"ack":true')).length, 0);

  announce(target, { role: "content", half, ack: false });
  assert.equal(page.calls.length, 1);
  assert.ok(page.calls[0].endsWith(half));
  page.handle.cancel();
});

test("an ack completes without a reply", () => {
  const target = new EventTarget();
  const content = side(target, "content");
  const seen = spy(target);
  const half = "c".repeat(16);
  announce(target, { role: "page", half, ack: true });
  assert.equal(content.calls.length, 1);
  assert.ok(content.calls[0].startsWith("dsm:" + half));
  assert.equal(seen.length, 1); // only the injected ack
});

test("after completion nothing is answered and onReady is not called again", () => {
  const target = new EventTarget();
  const page = side(target, "page");
  const content = side(target, "content");
  const seen = spy(target);
  announce(target, { role: "content", half: "d".repeat(16), ack: false });
  announce(target, { role: "page", half: "e".repeat(16), ack: false });
  announce(target, { role: "content", half: "d".repeat(16), ack: true });
  assert.equal(page.calls.length, 1);
  assert.equal(content.calls.length, 1);
  assert.equal(seen.length, 3); // only what this test dispatched
});

test("a third instance of a role cannot join a finished handshake", () => {
  const target = new EventTarget();
  side(target, "page");
  side(target, "content");
  const late = side(target, "content");
  assert.deepEqual(late.calls, []);
  late.handle.cancel();
});

test("cancel stops listening and is safe to repeat", () => {
  const target = new EventTarget();
  const page = side(target, "page");
  page.handle.cancel();
  page.handle.cancel();
  const seen = spy(target);
  const content = side(target, "content");
  assert.deepEqual(page.calls, []);
  assert.deepEqual(content.calls, []);
  assert.equal(seen.length, 1);
  content.handle.cancel();
});

test("the listener is removed after the timeout", async () => {
  const target = new EventTarget();
  const page = side(target, "page", { timeoutMs: 15 });
  await new Promise((resolve) => setTimeout(resolve, 40));
  const seen = spy(target);
  const content = side(target, "content");
  assert.deepEqual(page.calls, []);
  assert.deepEqual(content.calls, []);
  assert.equal(seen.length, 1);
  content.handle.cancel();
});

test("the timer is cleared on completion and the default is 5 seconds", () => {
  const target = new EventTarget();
  const timers = [];
  const cleared = [];
  const io = {
    setTimer: (fn, ms) => {
      timers.push(ms);
      return timers.length;
    },
    clearTimer: (handle) => cleared.push(handle),
  };
  side(target, "page", io);
  assert.deepEqual(timers, [5000]);
  side(target, "content", { ...io, timeoutMs: 100 });
  assert.deepEqual(timers, [5000, 100]);
  assert.deepEqual(cleared.sort(), [1, 2]);
});

test("injected listen / emit / parse / stringify are used instead of the target", () => {
  const target = new EventTarget();
  const used = { listen: 0, unlisten: 0, emit: 0, parse: 0, stringify: 0 };
  const page = side(null, "page", {
    listen: (type, fn) => {
      used.listen += 1;
      target.addEventListener(type, fn);
    },
    unlisten: (type, fn) => {
      used.unlisten += 1;
      target.removeEventListener(type, fn);
    },
    emit: (type, detail) => {
      used.emit += 1;
      target.dispatchEvent(new CustomEvent(type, { detail }));
    },
    parse: (text) => {
      used.parse += 1;
      return JSON.parse(text);
    },
    stringify: (value) => {
      used.stringify += 1;
      return JSON.stringify(value);
    },
  });
  const content = side(target, "content");
  assert.equal(page.calls[0], content.calls[0]);
  assert.equal(used.listen, 1);
  assert.equal(used.unlisten, 1);
  assert.equal(used.emit, 2);
  assert.ok(used.parse >= 1);
  assert.equal(used.stringify, 2);
});

test("an unknown role is rejected", () => {
  assert.throws(() => startHandshake({ role: "other", target: new EventTarget(), onReady() {} }), TypeError);
});
