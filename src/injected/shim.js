/**
 * The MAIN-world shim (docs/DESIGN.md, 8.2 and 8.3).
 *
 * It hooks XMLHttpRequest and fetch for the few chat endpoints listed in
 * core/site.js and forwards what it sees to the content script over the
 * private channel. It holds no user data and knows nothing about memories:
 * it only applies what the content script answers. Every path fails open, so
 * any error here leaves the native behaviour and the original request.
 */
import { classifyUrl, isStreamKind } from "../core/site.js";
import { startHandshake } from "../core/handshake.js";

/** Version of the call protocol, sent in `hello`. */
export const SHIM_PROTOCOL = 1;

/** Strings whose absence means a history response needs no cleaning. */
const MARKERS = ["dsm-", "MEMORY_SYSTEM", "dsmemory"];

/** Windows that already have the shim (no flag is left on the page). */
const installed = new WeakSet();

/**
 * @param {unknown} text
 * @returns {boolean}
 */
function hasMarkers(text) {
  if (typeof text !== "string") return false;
  for (let i = 0; i < MARKERS.length; i += 1) {
    if (text.indexOf(MARKERS[i]) !== -1) return true;
  }
  return false;
}

/**
 * Give a replacement the `name` and `length` of the function it replaces.
 * @param {Function} fn
 * @param {string} name
 * @param {number} length
 * @returns {Function}
 */
function likeNative(fn, name, length) {
  try {
    Object.defineProperty(fn, "name", { value: name, configurable: true });
    Object.defineProperty(fn, "length", { value: length, configurable: true });
  } catch {
    // Cosmetic only.
  }
  return fn;
}

/**
 * Install the shim on a window-like object.
 * @param {any} win
 * @returns {{ isConnected(): boolean, cancel(): void } | null} null when already installed or unusable
 */
export function installShim(win) {
  if (!win || (typeof win !== "object" && typeof win !== "function")) return null;
  if (installed.has(win)) return null;
  installed.add(win);

  // ── Native references, captured before any page script can replace them ──
  const nativeDispatch = win.dispatchEvent;
  const nativeAddListener = win.addEventListener;
  const nativeRemoveListener = win.removeEventListener;
  const NativeCustomEvent = win.CustomEvent;
  const nativeJson = win.JSON || JSON;
  const jsonParse = nativeJson.parse;
  const jsonStringify = nativeJson.stringify;
  const defineProperty = Object.defineProperty;
  const getDescriptor = Object.getOwnPropertyDescriptor;
  const nativeSetTimeout = win.setTimeout;
  const nativeClearTimeout = win.clearTimeout;
  const nativeConfirm = win.confirm;
  const NativeDOMException = win.DOMException;
  const NativeTextDecoder = win.TextDecoder;

  const NativeXHR = win.XMLHttpRequest;
  const xhrProto = NativeXHR && NativeXHR.prototype;
  const xhrOpen = xhrProto && xhrProto.open;
  const xhrSend = xhrProto && xhrProto.send;
  const xhrAddListener = xhrProto && xhrProto.addEventListener;
  const xhrRemoveListener = xhrProto && xhrProto.removeEventListener;

  /** Getter of an XHR prototype accessor, or null. */
  const protoGetter = (name) => {
    try {
      let proto = xhrProto;
      while (proto) {
        const desc = getDescriptor(proto, name);
        if (desc) return typeof desc.get === "function" ? desc.get : null;
        proto = Object.getPrototypeOf(proto);
      }
    } catch {
      // Fall through.
    }
    return null;
  };
  const getResponseText = protoGetter("responseText");
  const getResponse = protoGetter("response");
  const getResponseType = protoGetter("responseType");
  const getReadyState = protoGetter("readyState");
  const getStatus = protoGetter("status");
  const readXhr = (getter, xhr, name) => (getter ? getter.call(xhr) : xhr[name]);

  const nativeFetch = win.fetch;
  const NativeResponse = win.Response;
  const NativeHeaders = win.Headers;
  const NativeRequest = win.Request;
  const responseClone = NativeResponse && NativeResponse.prototype && NativeResponse.prototype.clone;
  const responseText = NativeResponse && NativeResponse.prototype && NativeResponse.prototype.text;
  const requestClone = NativeRequest && NativeRequest.prototype && NativeRequest.prototype.clone;
  const requestText = NativeRequest && NativeRequest.prototype && NativeRequest.prototype.text;

  if (
    typeof nativeDispatch !== "function" ||
    typeof nativeAddListener !== "function" ||
    typeof nativeRemoveListener !== "function" ||
    typeof NativeCustomEvent !== "function"
  ) {
    return null;
  }

  // ── The channel ──────────────────────────────────────────────────────
  const listen = (type, fn) => nativeAddListener.call(win, type, fn);
  const unlisten = (type, fn) => nativeRemoveListener.call(win, type, fn);
  const emit = (type, detail) => void nativeDispatch.call(win, new NativeCustomEvent(type, { detail }));

  let channel = null;
  let connected = false;
  let depth = 0;
  let slot = null;
  let counter = 0;
  const nextId = () => String((counter += 1));

  /** Collects the reply the content script dispatches during our dispatch. */
  const onAnswer = (event) => {
    if (depth > 0) slot = event ? event.detail : null;
  };

  /**
   * Synchronous call to the content script. Never throws.
   * @param {object} msg
   * @returns {any} the reply object, or null ("do nothing")
   */
  function call(msg) {
    if (!connected) return null;
    const outer = slot;
    slot = null;
    depth += 1;
    let raw = null;
    try {
      emit(channel + ":q", jsonStringify(msg));
      raw = slot;
    } catch {
      raw = null;
    } finally {
      depth -= 1;
      slot = outer;
    }
    if (typeof raw !== "string") return null;
    try {
      const reply = jsonParse(raw);
      return reply && typeof reply === "object" ? reply : null;
    } catch {
      return null;
    }
  }

  const baseUrl = () => {
    try {
      return win.location.href;
    } catch {
      return undefined;
    }
  };

  const abortError = () => {
    const text = "The operation was aborted.";
    if (typeof NativeDOMException === "function") return new NativeDOMException(text, "AbortError");
    const error = new Error(text);
    error.name = "AbortError";
    return error;
  };

  /**
   * Ask the content script about a share request.
   * @returns {boolean} true when the user declined
   */
  function shareDeclined(id, body) {
    const reply = call({ t: "share", id, body });
    if (!reply || typeof reply.confirm !== "string") return false;
    if (typeof nativeConfirm !== "function") return false;
    return nativeConfirm.call(win, reply.confirm) === false;
  }

  /** @returns {string} cleaned history text, or `raw` itself when unchanged */
  function cleanHistoryText(id, raw) {
    if (!hasMarkers(raw)) return raw;
    const reply = call({ t: "history", id, text: raw });
    return reply && typeof reply.text === "string" ? reply.text : raw;
  }

  // ── XMLHttpRequest ───────────────────────────────────────────────────

  /** @type {WeakMap<object, { method: string, url: string, kind: string | null, id: string, getters: boolean, textCache: any, jsonCache: any }>} */
  const xhrStates = new WeakMap();

  /** Read-only tap: forwards new response text as it arrives, then `end`. */
  function tapXhr(xhr, id) {
    let sent = 0;
    let ended = false;
    const pump = () => {
      if (ended) return;
      try {
        const type = readXhr(getResponseType, xhr, "responseType");
        if (type !== "" && type !== "text" && type !== undefined) return;
        const text = readXhr(getResponseText, xhr, "responseText");
        if (typeof text !== "string" || text.length <= sent) return;
        const piece = text.slice(sent);
        sent = text.length;
        call({ t: "chunk", id, text: piece });
      } catch {
        // Read-only: nothing to undo.
      }
    };
    const detach = () => {
      try {
        xhrRemoveListener.call(xhr, "progress", pump);
        xhrRemoveListener.call(xhr, "readystatechange", pump);
        xhrRemoveListener.call(xhr, "loadend", onLoadEnd);
      } catch {
        // Ignore.
      }
    };
    const finish = (status) => {
      if (ended) return;
      pump();
      ended = true;
      detach();
      call({ t: "end", id, status });
    };
    function onLoadEnd() {
      let status = 0;
      try {
        status = Number(readXhr(getStatus, xhr, "status")) || 0;
      } catch {
        status = 0;
      }
      finish(status);
    }
    xhrAddListener.call(xhr, "progress", pump);
    xhrAddListener.call(xhr, "readystatechange", pump);
    xhrAddListener.call(xhr, "loadend", onLoadEnd);
    return { fail: () => finish(0) };
  }

  /** Instance getters that return cleaned history once the request is done. */
  function installHistoryGetters(xhr, state) {
    if (state.getters || !getResponseText || !getResponse) return;
    const active = () => {
      try {
        return state.kind === "history" && connected && readXhr(getReadyState, xhr, "readyState") === 4;
      } catch {
        return false;
      }
    };
    const cleanText = (raw) => {
      if (typeof raw !== "string") return raw;
      const cache = state.textCache;
      if (cache && cache.raw === raw) return cache.out;
      const out = cleanHistoryText(state.id, raw);
      state.textCache = { raw, out };
      return out;
    };
    const cleanObject = (raw) => {
      if (!raw || typeof raw !== "object") return raw;
      const cache = state.jsonCache;
      if (cache && cache.raw === raw) return cache.out;
      let out = raw;
      const text = jsonStringify(raw);
      const cleaned = cleanHistoryText(state.id, text);
      if (cleaned !== text) out = jsonParse(cleaned);
      state.jsonCache = { raw, out };
      return out;
    };
    defineProperty(xhr, "responseText", {
      configurable: true,
      enumerable: true,
      get() {
        const raw = getResponseText.call(this); // throws exactly as the native getter does
        try {
          if (this === xhr && active()) return cleanText(raw);
        } catch {
          // Fall through to the native value.
        }
        return raw;
      },
    });
    defineProperty(xhr, "response", {
      configurable: true,
      enumerable: true,
      get() {
        const raw = getResponse.call(this);
        try {
          if (this === xhr && active()) {
            const type = readXhr(getResponseType, xhr, "responseType");
            if (type === "" || type === "text") return cleanText(raw);
            if (type === "json") return cleanObject(raw);
          }
        } catch {
          // Fall through to the native value.
        }
        return raw;
      },
    });
    state.getters = true;
  }

  /**
   * Decide what to do with one XHR send. May throw; the caller fails open.
   * @returns {{ decline?: boolean, replace?: boolean, body?: string, tap?: { fail(): void } } | null}
   */
  function planXhr(xhr, body) {
    const state = xhrStates.get(xhr);
    if (!state) return null;
    const kind = classifyUrl(state.url, baseUrl());
    state.kind = kind;
    if (!kind) return null;
    const id = nextId();
    state.id = id;
    state.textCache = null;
    state.jsonCache = null;

    if (kind === "completion" || kind === "edit") {
      if (typeof body !== "string") return null;
      const reply = call({ t: "send", id, kind, url: state.url, body });
      const plan = { replace: false, body: undefined, tap: tapXhr(xhr, id) };
      if (reply && typeof reply.body === "string") {
        plan.replace = true;
        plan.body = reply.body;
      }
      return plan;
    }
    if (isStreamKind(kind)) {
      call({ t: "send", id, kind, url: state.url, body: typeof body === "string" ? body : "" });
      return { tap: tapXhr(xhr, id) };
    }
    if (kind === "history") {
      installHistoryGetters(xhr, state);
      return null;
    }
    if (kind === "share") {
      if (typeof body !== "string") return null;
      return shareDeclined(id, body) ? { decline: true } : null;
    }
    return null;
  }

  if (xhrProto && typeof xhrOpen === "function" && typeof xhrSend === "function") {
    const hooks = {
      open(method, url) {
        try {
          let state = xhrStates.get(this);
          if (!state) {
            state = { method: "", url: "", kind: null, id: "", getters: false, textCache: null, jsonCache: null };
            xhrStates.set(this, state);
          }
          state.method = String(method);
          state.url = typeof url === "string" ? url : String(url);
          state.kind = null;
          state.textCache = null;
          state.jsonCache = null;
        } catch {
          // The request simply will not be recognised.
        }
        return xhrOpen.apply(this, arguments);
      },
      send(body) {
        if (!connected) return xhrSend.apply(this, arguments);
        let plan = null;
        try {
          plan = planXhr(this, body);
        } catch {
          plan = null;
        }
        if (!plan) return xhrSend.apply(this, arguments);
        if (plan.decline) throw abortError();
        try {
          return plan.replace ? xhrSend.call(this, plan.body) : xhrSend.apply(this, arguments);
        } catch (error) {
          if (plan.tap) plan.tap.fail();
          throw error;
        }
      },
    };
    try {
      xhrProto.open = likeNative(hooks.open, "open", xhrOpen.length);
      xhrProto.send = likeNative(hooks.send, "send", xhrSend.length);
    } catch {
      // Leave XHR native.
    }
  }

  // ── fetch ────────────────────────────────────────────────────────────

  const fetchUrl = (input) => {
    if (typeof input === "string") return input;
    if (input && typeof input.href === "string") return input.href; // URL
    if (input && typeof input.url === "string") return input.url; // Request
    return String(input);
  };

  /** @returns {string | null | Promise<string>} the request body when it is text we can read */
  function readFetchBody(input, init) {
    if (init && init.body !== undefined && init.body !== null) {
      return typeof init.body === "string" ? init.body : null;
    }
    if (input && typeof input === "object" && typeof input.url === "string" && requestClone && requestText) {
      if (input.body === null || input.body === undefined) return null;
      return requestText.call(requestClone.call(input));
    }
    return null;
  }

  /** Same request, different body; every other option is kept. */
  function withBody(input, init, body) {
    const next = {};
    if (init) for (const key in init) next[key] = init[key];
    next.body = body;
    if (typeof input === "string" || (input && typeof input.href === "string")) return [input, next];
    return [new NativeRequest(input, next)];
  }

  /** Read a clone of the reply in the background; the original is untouched. */
  function tapResponse(response, id) {
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      call({ t: "end", id, status: Number(response.status) || 0 });
    };
    try {
      const copy = responseClone.call(response);
      const stream = copy.body;
      if (!stream || typeof NativeTextDecoder !== "function") {
        end();
        return;
      }
      const reader = stream.getReader();
      const decoder = new NativeTextDecoder();
      const step = () =>
        reader.read().then((part) => {
          if (ended) return undefined;
          if (part.done) {
            const tail = decoder.decode();
            if (tail) call({ t: "chunk", id, text: tail });
            end();
            return undefined;
          }
          const text = decoder.decode(part.value, { stream: true });
          if (text) call({ t: "chunk", id, text });
          return step();
        });
      step().catch(end);
    } catch {
      end();
    }
  }

  /** A history reply with cleaned text, or the original when nothing changed. */
  async function cleanResponse(response, id) {
    const raw = await responseText.call(responseClone.call(response));
    const cleaned = cleanHistoryText(id, raw);
    if (cleaned === raw) return response;
    const rebuilt = new NativeResponse(cleaned, {
      status: response.status,
      statusText: response.statusText,
      headers: typeof NativeHeaders === "function" ? new NativeHeaders(response.headers) : response.headers,
    });
    try {
      defineProperty(rebuilt, "url", { value: response.url, configurable: true });
      defineProperty(rebuilt, "redirected", { value: response.redirected, configurable: true });
    } catch {
      // Cosmetic only.
    }
    return rebuilt;
  }

  async function hookedFetch(kind, url, input, init, args) {
    const id = nextId();
    let finalArgs = args;
    let tap = false;
    let decline = false;
    try {
      let body = readFetchBody(input, init);
      if (body && typeof body !== "string") body = await body;
      if (kind === "completion" || kind === "edit") {
        if (typeof body === "string") {
          tap = true;
          const reply = call({ t: "send", id, kind, url, body });
          if (reply && typeof reply.body === "string" && reply.body !== body) {
            finalArgs = withBody(input, init, reply.body);
          }
        }
      } else if (isStreamKind(kind)) {
        tap = true;
        call({ t: "send", id, kind, url, body: typeof body === "string" ? body : "" });
      } else if (kind === "share") {
        if (typeof body === "string") decline = shareDeclined(id, body);
      }
    } catch {
      finalArgs = args;
    }
    if (decline) throw abortError();

    let response;
    try {
      response = await nativeFetch.apply(win, finalArgs);
    } catch (error) {
      if (tap) call({ t: "end", id, status: 0 });
      throw error;
    }
    try {
      if (tap) tapResponse(response, id);
      else if (kind === "history") return await cleanResponse(response, id);
    } catch {
      // Deliver the original reply.
    }
    return response;
  }

  if (typeof nativeFetch === "function") {
    const hooks = {
      fetch(input, init) {
        if (!connected) return nativeFetch.apply(win, arguments);
        let kind = null;
        let url = "";
        try {
          url = fetchUrl(input);
          kind = classifyUrl(url, baseUrl());
        } catch {
          kind = null;
        }
        if (!kind) return nativeFetch.apply(win, arguments);
        return hookedFetch(kind, url, input, init, arguments);
      },
    };
    try {
      win.fetch = likeNative(hooks.fetch, "fetch", nativeFetch.length);
    } catch {
      // Leave fetch native.
    }
  }

  // ── Handshake ────────────────────────────────────────────────────────
  const handshake = startHandshake({
    role: "page",
    target: win,
    listen,
    unlisten,
    emit,
    parse: jsonParse,
    stringify: jsonStringify,
    setTimer: (fn, ms) => nativeSetTimeout.call(win, fn, ms),
    clearTimer: (handle) => nativeClearTimeout.call(win, handle),
    onReady(name) {
      channel = name;
      listen(name + ":a", onAnswer);
      connected = true;
      call({ t: "hello", v: SHIM_PROTOCOL });
    },
  });

  return {
    isConnected: () => connected,
    cancel: () => handshake.cancel(),
  };
}
