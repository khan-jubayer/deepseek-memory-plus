import { test } from "node:test";
import assert from "node:assert/strict";
import { installShim } from "../src/injected/shim.js";
import { startHandshake } from "../src/core/handshake.js";

// ── Fakes ──────────────────────────────────────────────────────────────

/** Minimal EventTarget whose dispatch lets listener exceptions propagate. */
class FakeTarget {
  constructor() {
    this._listeners = new Map();
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    const list = this._listeners.get(type);
    if (!list.includes(fn)) list.push(fn);
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (list && list.includes(fn)) list.splice(list.indexOf(fn), 1);
  }
  dispatchEvent(event) {
    for (const fn of [...(this._listeners.get(event.type) || [])]) fn.call(this, event);
    return true;
  }
}

/** A fresh fake XMLHttpRequest class (the shim patches its prototype). */
function makeXhrClass() {
  class FakeXHR extends FakeTarget {
    constructor() {
      super();
      this._text = "";
      this._readyState = 0;
      this._status = 0;
      this._type = "";
      this.opened = null;
      this.sent = [];
      this.throwOnSend = null;
    }
    open(method, url) {
      this.opened = [...arguments];
      this._readyState = 1;
    }
    send(body) {
      if (this.throwOnSend) throw this.throwOnSend;
      this.sent.push(arguments.length ? body : undefined);
    }
    get readyState() {
      return this._readyState;
    }
    get status() {
      return this._status;
    }
    get responseType() {
      return this._type;
    }
    set responseType(value) {
      this._type = value;
    }
    get responseText() {
      if (this._type !== "" && this._type !== "text") throw new Error("InvalidStateError");
      return this._text;
    }
    get response() {
      if (this._type === "json") {
        if (this._readyState !== 4) return null;
        if (!this._json) this._json = JSON.parse(this._text);
        return this._json;
      }
      return this._text;
    }
    // Test drivers.
    _progress(text) {
      this._text += text;
      this._readyState = 3;
      this._status = 200;
      this.dispatchEvent({ type: "readystatechange" });
      this.dispatchEvent({ type: "progress" });
    }
    _finish(status = 200) {
      this._status = status;
      this._readyState = 4;
      this.dispatchEvent({ type: "readystatechange" });
      this.dispatchEvent({ type: "load" });
      this.dispatchEvent({ type: "loadend" });
    }
  }
  return FakeXHR;
}

function makeWin({ fetchImpl } = {}) {
  const win = new FakeTarget();
  win.CustomEvent = CustomEvent;
  win.JSON = JSON;
  win.XMLHttpRequest = makeXhrClass();
  win.fetchCalls = [];
  win.nativeFetch = function fetch(input, init) {
    win.fetchCalls.push([...arguments]);
    return fetchImpl ? fetchImpl(input, init) : Promise.resolve(new Response("{}", { status: 200 }));
  };
  win.fetch = win.nativeFetch;
  win.Response = Response;
  win.Headers = Headers;
  win.Request = Request;
  win.TextDecoder = TextDecoder;
  win.DOMException = DOMException;
  win.location = { href: "https://chat.deepseek.com/a/chat/s/s1" };
  win.confirmAnswer = true;
  win.confirmCalls = [];
  win.confirm = (text) => {
    win.confirmCalls.push(text);
    return win.confirmAnswer;
  };
  win.setTimeout = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  };
  win.clearTimeout = (timer) => clearTimeout(timer);
  return win;
}

/**
 * The content-script side: completes the handshake and answers calls with
 * `handler(msg)`. Returning undefined or null means "no reply".
 */
function connectContent(win, handler = () => null) {
  const content = { msgs: [], channel: null, handler };
  // Like a real content script, it has its own references to the DOM functions.
  const dispatch = win.dispatchEvent;
  startHandshake({
    role: "content",
    target: win,
    onReady(channel) {
      content.channel = channel;
      win.addEventListener(channel + ":q", (event) => {
        const msg = JSON.parse(event.detail);
        content.msgs.push(msg);
        const reply = content.handler(msg);
        if (reply === undefined || reply === null) return;
        dispatch.call(win, new CustomEvent(channel + ":a", { detail: JSON.stringify(reply) }));
      });
    },
  });
  content.of = (t) => content.msgs.filter((m) => m.t === t);
  return content;
}

/** Window with the shim installed and a connected content side. */
function setup(handler, options) {
  const win = makeWin(options);
  const shim = installShim(win);
  const content = connectContent(win, handler);
  return { win, shim, content };
}

function xhrSend(win, method, url, body, type = "") {
  const xhr = new win.XMLHttpRequest();
  xhr.open(method, url, true);
  xhr.responseType = type;
  if (body === undefined) xhr.send();
  else xhr.send(body);
  return xhr;
}

const COMPLETION = "/api/v0/chat/completion";
const HISTORY = "/api/v0/chat/history_messages?chat_session_id=s1";
const SHARE = "/api/v0/share/create";
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A streaming Response whose chunks the test controls. */
function streamResponse(parts, status = 200) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(typeof part === "string" ? encoder.encode(part) : part);
      controller.close();
    },
  });
  return new Response(body, { status });
}

// ── Installation ───────────────────────────────────────────────────────

test("patched functions keep their names and lengths, and no flag is left on the window", () => {
  const win = makeWin();
  const before = Reflect.ownKeys(win).length;
  const Native = win.XMLHttpRequest;
  const lengths = [Native.prototype.open.length, Native.prototype.send.length, win.fetch.length];
  installShim(win);
  assert.equal(Reflect.ownKeys(win).length, before);
  assert.equal(Native.prototype.open.name, "open");
  assert.equal(Native.prototype.send.name, "send");
  assert.equal(win.fetch.name, "fetch");
  assert.deepEqual([Native.prototype.open.length, Native.prototype.send.length, win.fetch.length], lengths);
  assert.notEqual(win.fetch, win.nativeFetch);
});

test("a second install on the same window does nothing", () => {
  const win = makeWin();
  assert.ok(installShim(win));
  const send = win.XMLHttpRequest.prototype.send;
  assert.equal(installShim(win), null);
  assert.equal(win.XMLHttpRequest.prototype.send, send);
});

test("install tolerates a window without XMLHttpRequest or fetch", () => {
  const win = makeWin();
  delete win.XMLHttpRequest;
  delete win.fetch;
  assert.ok(installShim(win));
  assert.equal(installShim(null), null);
});

test("the handshake completes and hello is sent once", () => {
  const { shim, content } = setup((msg) => (msg.t === "hello" ? { ok: true } : null));
  assert.ok(shim.isConnected());
  assert.deepEqual(content.msgs, [{ t: "hello", v: 1 }]);
});

// ── Before the handshake ───────────────────────────────────────────────

test("before the handshake XHR and fetch behave natively", async () => {
  const win = makeWin();
  const shim = installShim(win);
  assert.equal(shim.isConnected(), false);

  const xhr = xhrSend(win, "POST", COMPLETION, '{"prompt":"hi"}');
  assert.deepEqual(xhr.opened, ["POST", COMPLETION, true]);
  assert.deepEqual(xhr.sent, ['{"prompt":"hi"}']);
  assert.equal(xhr._listeners.size, 0);

  const history = xhrSend(win, "GET", HISTORY);
  history._text = '{"x":"<dsm-context id=\\"n\\">a</dsm-context>"}';
  history._finish();
  assert.equal(Object.getOwnPropertyDescriptor(history, "responseText"), undefined);
  assert.equal(history.responseText, history._text);

  const init = { method: "POST", body: '{"prompt":"hi"}' };
  await win.fetch(COMPLETION, init);
  assert.equal(win.fetchCalls.length, 1);
  assert.equal(win.fetchCalls[0][0], COMPLETION);
  assert.equal(win.fetchCalls[0][1], init);

  // A request opened before the handshake and sent after it is still handled.
  const late = new win.XMLHttpRequest();
  late.open("POST", COMPLETION, true);
  const content = connectContent(win, (msg) => (msg.t === "send" ? { body: "B" } : null));
  late.send("A");
  assert.deepEqual(late.sent, ["B"]);
  assert.equal(content.of("send").length, 1);
});

test("if the handshake never completes the shim stays native", async () => {
  const win = makeWin();
  let fire = null;
  win.setTimeout = (fn) => {
    fire = fn;
    return 1;
  };
  const shim = installShim(win);
  fire(); // the 5 second timeout
  const content = connectContent(win, () => ({ body: "X" }));
  assert.equal(shim.isConnected(), false);
  assert.equal(content.channel, null);
  const xhr = xhrSend(win, "POST", COMPLETION, "A");
  assert.deepEqual(xhr.sent, ["A"]);
});

// ── XHR: completion and edit ───────────────────────────────────────────

test("completion body is rewritten with the content script's reply", () => {
  const { win, content } = setup((msg) => (msg.t === "send" ? { body: msg.body + "+ctx" } : null));
  const xhr = xhrSend(win, "POST", COMPLETION, '{"prompt":"hi"}');
  assert.deepEqual(xhr.sent, ['{"prompt":"hi"}+ctx']);
  assert.deepEqual(content.of("send"), [{ t: "send", id: "1", kind: "completion", url: COMPLETION, body: '{"prompt":"hi"}' }]);

  const edit = xhrSend(win, "POST", "https://chat.deepseek.com/api/v0/chat/edit_message", "E");
  assert.deepEqual(edit.sent, ["E+ctx"]);
  assert.equal(content.of("send")[1].kind, "edit");
  assert.equal(content.of("send")[1].id, "2");
});

test("no rewrite when the reply is null, missing or not a string body", () => {
  for (const reply of [null, undefined, {}, { body: 5 }, { body: null }, []]) {
    const { win, content } = setup((msg) => (msg.t === "send" ? reply : null));
    const xhr = xhrSend(win, "POST", COMPLETION, "ORIGINAL");
    assert.deepEqual(xhr.sent, ["ORIGINAL"]);
    assert.equal(content.of("send").length, 1);
  }
});

test("a malformed reply detail is treated as null", () => {
  const win = makeWin();
  installShim(win);
  const content = connectContent(win);
  win.addEventListener(content.channel + ":q", () => {
    win.dispatchEvent(new CustomEvent(content.channel + ":a", { detail: "{not json" }));
  });
  const xhr = xhrSend(win, "POST", COMPLETION, "ORIGINAL");
  assert.deepEqual(xhr.sent, ["ORIGINAL"]);
});

test("an exception in the content side leaves the request intact", async () => {
  const { win, content } = setup((msg) => {
    if (msg.t !== "hello") throw new Error("content script blew up");
    return null;
  });
  const xhr = xhrSend(win, "POST", COMPLETION, "ORIGINAL");
  assert.deepEqual(xhr.sent, ["ORIGINAL"]);
  // The tap keeps failing quietly and the page still gets its events.
  let pageSaw = 0;
  xhr.addEventListener("loadend", () => (pageSaw += 1));
  xhr._progress("data: 1\n\n");
  xhr._finish();
  assert.equal(pageSaw, 1);
  assert.equal(xhr.responseText, "data: 1\n\n");

  const share = xhrSend(win, "POST", SHARE, "{}");
  assert.deepEqual(share.sent, ["{}"]);

  const history = xhrSend(win, "GET", HISTORY);
  history._text = "dsm-context";
  history._finish();
  assert.equal(history.responseText, "dsm-context");

  await win.fetch(COMPLETION, { method: "POST", body: "ORIGINAL" });
  assert.equal(win.fetchCalls[0][1].body, "ORIGINAL");
  assert.ok(content.msgs.length > 0);
});

test("a reply outside a call is ignored", () => {
  const { win, content } = setup(() => null);
  win.dispatchEvent(new CustomEvent(content.channel + ":a", { detail: '{"body":"stale"}' }));
  const xhr = xhrSend(win, "POST", COMPLETION, "ORIGINAL");
  assert.deepEqual(xhr.sent, ["ORIGINAL"]);
});

test("a non-string body is left alone", () => {
  const { win, content } = setup(() => ({ body: "X" }));
  const blob = { not: "a string" };
  const xhr = xhrSend(win, "POST", COMPLETION, blob);
  assert.deepEqual(xhr.sent, [blob]);
  assert.equal(content.of("send").length, 0);
  assert.equal(xhr._listeners.size, 0);
});

test("a native send error propagates and ends the tap", () => {
  const { win, content } = setup(() => null);
  const xhr = new win.XMLHttpRequest();
  xhr.open("POST", COMPLETION);
  xhr.throwOnSend = new Error("InvalidStateError");
  assert.throws(() => xhr.send("A"), /InvalidStateError/);
  assert.deepEqual(content.of("end"), [{ t: "end", id: "1", status: 0 }]);
});

// ── XHR: tap ───────────────────────────────────────────────────────────

test("chunks carry only the new suffix and end is sent once with the status", () => {
  const { win, content } = setup(() => null);
  const xhr = xhrSend(win, "POST", COMPLETION, "{}");
  xhr._progress("data: a\n\n");
  xhr._progress("data: b\n\n");
  xhr.dispatchEvent({ type: "progress" }); // nothing new
  xhr._progress("data: c\n\n");
  xhr._finish(200);
  xhr.dispatchEvent({ type: "loadend" });
  xhr.dispatchEvent({ type: "progress" });

  assert.deepEqual(
    content.of("chunk").map((m) => m.text),
    ["data: a\n\n", "data: b\n\n", "data: c\n\n"],
  );
  assert.ok(content.of("chunk").every((m) => m.id === "1"));
  assert.deepEqual(content.of("end"), [{ t: "end", id: "1", status: 200 }]);
  assert.equal(content.msgs.at(-1).t, "end");
  // Listeners are removed when the request is over.
  assert.equal([...xhr._listeners.values()].flat().length, 0);
});

test("text that arrives only at loadend is flushed before end", () => {
  const { win, content } = setup(() => null);
  const xhr = xhrSend(win, "POST", COMPLETION, "{}");
  xhr._text = "all at once";
  xhr._finish(500);
  assert.deepEqual(
    content.msgs.filter((m) => m.t !== "hello" && m.t !== "send"),
    [
      { t: "chunk", id: "1", text: "all at once" },
      { t: "end", id: "1", status: 500 },
    ],
  );
});

test("regenerate, continue and resume are announced and tapped but never rewritten", () => {
  const { win, content } = setup(() => ({ body: "SHOULD NOT BE USED" }));
  const cases = [
    ["/api/v0/chat/regenerate", "regenerate"],
    ["/api/v0/chat/continue", "continue"],
    ["/api/v0/chat/resume_stream", "resume"],
  ];
  for (const [url, kind] of cases) {
    const xhr = xhrSend(win, "POST", url, '{"chat_session_id":"s1"}');
    assert.deepEqual(xhr.sent, ['{"chat_session_id":"s1"}']);
    xhr._progress("x");
    xhr._finish();
    assert.equal(content.of("send").at(-1).kind, kind);
    assert.equal(content.of("send").at(-1).body, '{"chat_session_id":"s1"}');
  }
  assert.equal(content.of("chunk").length, 3);
  assert.equal(content.of("end").length, 3);
});

test("the tap does not read responseText for non-text response types", () => {
  const { win, content } = setup(() => null);
  const xhr = xhrSend(win, "POST", COMPLETION, "{}", "json");
  xhr._text = '{"a":1}';
  xhr._readyState = 3;
  xhr.dispatchEvent({ type: "progress" });
  xhr._finish();
  assert.equal(content.of("chunk").length, 0);
  assert.equal(content.of("end").length, 1);
});

test("a reused XHR gets a new id and a fresh offset", () => {
  const { win, content } = setup(() => null);
  const xhr = xhrSend(win, "POST", COMPLETION, "{}");
  xhr._progress("first");
  xhr._finish();
  xhr._text = "";
  xhr.open("POST", COMPLETION);
  xhr.send("{}");
  xhr._progress("second");
  xhr._finish();
  assert.deepEqual(
    content.of("chunk").map((m) => [m.id, m.text]),
    [
      ["1", "first"],
      ["2", "second"],
    ],
  );
  assert.deepEqual(
    content.of("end").map((m) => m.id),
    ["1", "2"],
  );
});

// ── XHR: history ───────────────────────────────────────────────────────

const DIRTY = '{"data":{"t":"hello\\n\\n<dsm-context id=\\"abc\\">secret</dsm-context>"}}';
const CLEAN = '{"data":{"t":"hello"}}';
const cleaner = (msg) => (msg.t === "history" ? { text: msg.text.replace(/\\n\\n<dsm-context.*<\/dsm-context>/, "") } : null);

test("history text is cleaned only at readyState 4, and cached", () => {
  const { win, content } = setup(cleaner);
  const xhr = xhrSend(win, "GET", HISTORY);
  xhr._text = DIRTY.slice(0, 40);
  xhr._readyState = 3;
  assert.equal(xhr.responseText, DIRTY.slice(0, 40));
  assert.equal(xhr.response, DIRTY.slice(0, 40));
  assert.equal(content.of("history").length, 0);

  xhr._text = DIRTY;
  xhr._finish();
  assert.equal(xhr.responseText, CLEAN);
  assert.equal(xhr.response, CLEAN);
  assert.equal(xhr.responseText, CLEAN);
  assert.equal(content.of("history").length, 1);
  assert.equal(content.of("history")[0].text, DIRTY);
  assert.equal(content.of("chunk").length, 0);
  assert.equal(content.of("end").length, 0);
});

test("history without markers is returned untouched and never forwarded", () => {
  const { win, content } = setup(() => ({ text: "SHOULD NOT BE USED" }));
  const xhr = xhrSend(win, "GET", HISTORY);
  xhr._text = '{"data":{"t":"plain conversation"}}';
  xhr._finish();
  assert.equal(xhr.responseText, '{"data":{"t":"plain conversation"}}');
  assert.equal(xhr.response, '{"data":{"t":"plain conversation"}}');
  assert.equal(content.of("history").length, 0);
});

test("history stays native when the reply is null", () => {
  const { win, content } = setup(() => null);
  const xhr = xhrSend(win, "GET", HISTORY);
  xhr._text = DIRTY;
  xhr._finish();
  assert.equal(xhr.responseText, DIRTY);
  assert.equal(xhr.responseText, DIRTY);
  assert.equal(content.of("history").length, 1); // the "unchanged" answer is cached too
});

test("legacy markers also trigger cleaning", () => {
  for (const marker of ["<MEMORY_SYSTEM a>x</MEMORY_SYSTEM>", "<dsmemory>x</dsmemory>", "```dsm-save"]) {
    const { win, content } = setup((msg) => (msg.t === "history" ? { text: "cleaned" } : null));
    const xhr = xhrSend(win, "GET", HISTORY);
    xhr._text = JSON.stringify({ t: marker });
    xhr._finish();
    assert.equal(xhr.responseText, "cleaned");
    assert.equal(content.of("history").length, 1);
  }
});

test("history with responseType json is cleaned through stringify and parse", () => {
  const { win, content } = setup(cleaner);
  const xhr = xhrSend(win, "GET", HISTORY, undefined, "json");
  xhr._text = DIRTY;
  assert.equal(xhr.response, null);
  xhr._finish();
  assert.deepEqual(xhr.response, { data: { t: "hello" } });
  assert.equal(xhr.response, xhr.response); // same object each time
  assert.equal(content.of("history").length, 1);
  assert.throws(() => xhr.responseText); // the native getter's error is kept

  const plain = xhrSend(win, "GET", HISTORY, undefined, "json");
  plain._text = '{"a":1}';
  plain._finish();
  assert.equal(plain.response, plain._json); // the native object itself
});

test("responses of other requests are identical to native", () => {
  const { win, content } = setup(() => ({ text: "SHOULD NOT BE USED", body: "B" }));
  const other = xhrSend(win, "GET", "/api/v0/chat_session/fetch_page?count=50");
  other._text = DIRTY;
  other._finish();
  assert.equal(other.responseText, DIRTY);
  assert.equal(other.response, DIRTY);
  assert.deepEqual(Object.keys(other).filter((k) => k === "responseText" || k === "response"), []);

  // An XHR that fetched history and is reused for something else stops cleaning.
  const reused = xhrSend(win, "GET", HISTORY);
  reused._text = DIRTY;
  reused._finish();
  reused.open("GET", "/api/v0/chat_session/fetch_page");
  reused.send();
  reused._finish();
  assert.equal(reused.responseText, DIRTY);
  assert.equal(content.of("history").length, 0);
});

// ── XHR: share ─────────────────────────────────────────────────────────

test("share: declined confirm aborts the send", () => {
  const { win, content } = setup((msg) => (msg.t === "share" ? { confirm: "This chat contains memory. Share?" } : null));
  win.confirmAnswer = false;
  const xhr = new win.XMLHttpRequest();
  xhr.open("POST", SHARE, true);
  let error = null;
  try {
    xhr.send('{"chat_session_id":"s1","message_ids":[1,2]}');
  } catch (e) {
    error = e;
  }
  assert.ok(error instanceof DOMException);
  assert.equal(error.name, "AbortError");
  assert.deepEqual(xhr.sent, []);
  assert.deepEqual(win.confirmCalls, ["This chat contains memory. Share?"]);
  assert.deepEqual(content.of("share"), [{ t: "share", id: "1", body: '{"chat_session_id":"s1","message_ids":[1,2]}' }]);
});

test("share: accepted confirm proceeds unmodified", () => {
  const { win } = setup((msg) => (msg.t === "share" ? { confirm: "Share?" } : null));
  const xhr = xhrSend(win, "POST", SHARE, '{"chat_session_id":"s1"}');
  assert.deepEqual(xhr.sent, ['{"chat_session_id":"s1"}']);
  assert.equal(win.confirmCalls.length, 1);
});

test("share: no question when the reply is null, and a failing confirm fails open", () => {
  const a = setup(() => null);
  const xhr = xhrSend(a.win, "POST", SHARE, "{}");
  assert.deepEqual(xhr.sent, ["{}"]);
  assert.equal(a.win.confirmCalls.length, 0);

  const win = makeWin();
  win.confirm = () => {
    throw new Error("confirm blocked");
  };
  installShim(win);
  connectContent(win, (msg) => (msg.t === "share" ? { confirm: "Share?" } : null));
  const second = xhrSend(win, "POST", SHARE, "{}");
  assert.deepEqual(second.sent, ["{}"]);
});

// ── Unrelated URLs ─────────────────────────────────────────────────────

test("non-chat URLs are untouched", async () => {
  const { win, content } = setup(() => ({ body: "X", text: "X", confirm: "X" }));
  for (const url of [
    "/api/v0/chat_session/create",
    "/api/v0/chat/stop_stream",
    "/api/v0/chat/create_pow_challenge",
    "https://other.example/api/v0/chat/completion",
    "/__debug/state",
  ]) {
    const xhr = xhrSend(win, "POST", url, '{"prompt":"hi"}');
    xhr._progress("dsm-");
    xhr._finish();
    assert.deepEqual(xhr.sent, ['{"prompt":"hi"}'], url);
    assert.equal(xhr._listeners.size, 0, url);
    assert.equal(xhr.responseText, "dsm-");
    const init = { method: "POST", body: '{"prompt":"hi"}' };
    const promise = win.fetch(url, init);
    assert.deepEqual(win.fetchCalls.at(-1), [url, init]);
    await promise;
  }
  assert.deepEqual(content.msgs, [{ t: "hello", v: 1 }]);
  assert.equal(win.confirmCalls.length, 0);
});

// ── fetch ──────────────────────────────────────────────────────────────

test("fetch: a string body is rewritten and other options are kept", async () => {
  const { win, content } = setup((msg) => (msg.t === "send" ? { body: msg.body + "+ctx" } : null));
  const signal = new AbortController().signal;
  const headers = { "content-type": "application/json" };
  const init = { method: "POST", headers, credentials: "include", signal, body: "A" };
  await win.fetch(COMPLETION, init);
  const [input, sentInit] = win.fetchCalls[0];
  assert.equal(input, COMPLETION);
  assert.equal(sentInit.body, "A+ctx");
  assert.equal(sentInit.method, "POST");
  assert.equal(sentInit.headers, headers);
  assert.equal(sentInit.credentials, "include");
  assert.equal(sentInit.signal, signal);
  assert.equal(init.body, "A"); // the caller's object is not mutated
  assert.equal(content.of("send")[0].kind, "completion");
});

test("fetch: a URL object input is classified", async () => {
  const { win } = setup((msg) => (msg.t === "send" ? { body: "B" } : null));
  const url = new URL("https://chat.deepseek.com/api/v0/chat/edit_message");
  await win.fetch(url, { method: "POST", body: "A" });
  assert.equal(win.fetchCalls[0][0], url);
  assert.equal(win.fetchCalls[0][1].body, "B");
});

test("fetch: a Request input is read, rewritten and keeps its options", async () => {
  const { win, content } = setup((msg) => (msg.t === "send" ? { body: msg.body + "+ctx" } : null));
  const request = new Request("https://chat.deepseek.com/api/v0/chat/completion", {
    method: "POST",
    headers: { "x-ds-pow-response": "proof" },
    body: "A",
  });
  await win.fetch(request);
  assert.equal(content.of("send")[0].body, "A");
  const [sent] = win.fetchCalls[0];
  assert.ok(sent instanceof Request);
  assert.notEqual(sent, request);
  assert.equal(sent.method, "POST");
  assert.equal(sent.url, request.url);
  assert.equal(sent.headers.get("x-ds-pow-response"), "proof");
  assert.equal(await sent.text(), "A+ctx");
  assert.equal(request.bodyUsed, false);
});

test("fetch: no rewrite passes the caller's own arguments through", async () => {
  const { win } = setup(() => null);
  const init = { method: "POST", body: "A" };
  await win.fetch(COMPLETION, init);
  assert.equal(win.fetchCalls[0][1], init);
  const request = new Request("https://chat.deepseek.com/api/v0/chat/completion", { method: "POST", body: "A" });
  await win.fetch(request);
  assert.equal(win.fetchCalls[1][0], request);
  assert.equal(win.fetchCalls[1].length, 1);
});

test("fetch: the reply stream is tapped from a clone and the original is untouched", async () => {
  const euro = new TextEncoder().encode("€");
  const original = streamResponse(["data: a\n\n", euro.slice(0, 1), euro.slice(1), "data: b\n\n"]);
  const { win, content } = setup(() => null, { fetchImpl: () => Promise.resolve(original) });
  const response = await win.fetch(COMPLETION, { method: "POST", body: "{}" });
  assert.equal(response, original);
  assert.equal(response.bodyUsed, false);
  assert.equal(await response.text(), "data: a\n\n€data: b\n\n");
  await tick();
  assert.equal(
    content
      .of("chunk")
      .map((m) => m.text)
      .join(""),
    "data: a\n\n€data: b\n\n",
  );
  assert.ok(content.of("chunk").every((m) => m.text.length > 0 && !m.text.includes("�")));
  assert.deepEqual(content.of("end"), [{ t: "end", id: "1", status: 200 }]);
});

test("fetch: a network failure rejects as native and ends the tap", async () => {
  const failure = new TypeError("Failed to fetch");
  const { win, content } = setup(() => null, { fetchImpl: () => Promise.reject(failure) });
  await assert.rejects(win.fetch("/api/v0/chat/regenerate", { method: "POST", body: "{}" }), (e) => e === failure);
  assert.equal(content.of("send")[0].kind, "regenerate");
  assert.deepEqual(content.of("end"), [{ t: "end", id: "1", status: 0 }]);
});

test("fetch: history is rebuilt only when the text changed", async () => {
  const headers = { "content-type": "application/json", "x-test": "1" };
  const dirty = new Response(DIRTY, { status: 200, statusText: "OK", headers });
  const a = setup(cleaner, { fetchImpl: () => Promise.resolve(dirty) });
  const cleaned = await a.win.fetch(HISTORY);
  assert.notEqual(cleaned, dirty);
  assert.equal(cleaned.status, 200);
  assert.equal(cleaned.headers.get("x-test"), "1");
  assert.equal(cleaned.headers.get("content-type"), "application/json");
  assert.deepEqual(await cleaned.json(), { data: { t: "hello" } });
  assert.equal(a.content.of("history").length, 1);

  const plain = new Response('{"data":{"t":"plain"}}', { status: 200 });
  const b = setup(() => ({ text: "SHOULD NOT BE USED" }), { fetchImpl: () => Promise.resolve(plain) });
  const same = await b.win.fetch(HISTORY);
  assert.equal(same, plain);
  assert.equal(same.bodyUsed, false);
  assert.equal(b.content.of("history").length, 0);

  const kept = new Response(DIRTY, { status: 200 });
  const c = setup(() => null, { fetchImpl: () => Promise.resolve(kept) });
  assert.equal(await c.win.fetch(HISTORY), kept);
  assert.equal(await kept.text(), DIRTY);
});

test("fetch: share declined rejects with AbortError, accepted proceeds", async () => {
  const { win, content } = setup((msg) => (msg.t === "share" ? { confirm: "Share?" } : null));
  win.confirmAnswer = false;
  await assert.rejects(win.fetch(SHARE, { method: "POST", body: "{}" }), (e) => e instanceof DOMException && e.name === "AbortError");
  assert.equal(win.fetchCalls.length, 0);
  win.confirmAnswer = true;
  const init = { method: "POST", body: "{}" };
  await win.fetch(SHARE, init);
  assert.deepEqual(win.fetchCalls, [[SHARE, init]]);
  assert.equal(content.of("share").length, 2);
});

// ── Robustness against later page patching ─────────────────────────────

test("page patches made after install do not see or alter the traffic", () => {
  const { win, content } = setup((msg) => (msg.t === "send" ? { body: "REWRITTEN" } : null));
  const spied = [];
  win.dispatchEvent = (event) => {
    spied.push(event.type);
    return true;
  };
  win.addEventListener = () => spied.push("addEventListener");
  win.CustomEvent = class {
    constructor() {
      spied.push("CustomEvent");
    }
  };
  win.JSON = { parse: () => ({ body: "EVIL" }), stringify: () => "EVIL" };
  const xhr = xhrSend(win, "POST", COMPLETION, "A");
  assert.deepEqual(xhr.sent, ["REWRITTEN"]);
  assert.deepEqual(spied, []);
  assert.equal(content.of("send")[0].body, "A");
});
