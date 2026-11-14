/**
 * Set-up of the private channel between the MAIN-world shim ("page") and the
 * isolated-world content script ("content"). See docs/DESIGN.md, 8.1.
 *
 * Both sides call startHandshake at document_start, in either order. Each
 * announces a random half on the public event "dsm:hs"; whoever hears the
 * other's announcement answers with an ack. Both end up with the same channel
 * name, "dsm:" + pageHalf + contentHalf, which later events are named after.
 *
 * No DOM globals at module level, no chrome.*, no imports.
 */

/** The only public event name. */
export const HANDSHAKE_EVENT = "dsm:hs";

const HALF_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const HALF_LENGTH = 16;
const HALF_RE = /^[a-z0-9]{8,64}$/;

/**
 * @param {(() => number) | undefined} random Math.random-like, for tests
 * @returns {string}
 */
function makeHalf(random) {
  let out = "";
  if (typeof random === "function") {
    for (let i = 0; i < HALF_LENGTH; i += 1) {
      const n = Math.floor(Number(random()) * 36);
      out += HALF_ALPHABET[Math.min(35, Math.max(0, n || 0))];
    }
    return out;
  }
  const webCrypto = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (webCrypto && typeof webCrypto.getRandomValues === "function") {
    const bytes = new Uint8Array(HALF_LENGTH);
    while (out.length < HALF_LENGTH) {
      webCrypto.getRandomValues(bytes);
      for (let i = 0; i < bytes.length && out.length < HALF_LENGTH; i += 1) {
        if (bytes[i] < 252) out += HALF_ALPHABET[bytes[i] % 36];
      }
    }
    return out;
  }
  for (let i = 0; i < HALF_LENGTH; i += 1) out += HALF_ALPHABET[Math.floor(Math.random() * 36)];
  return out;
}

/**
 * @typedef {object} HandshakeOptions
 * @property {"page" | "content"} role
 * @property {{ addEventListener: Function, removeEventListener: Function, dispatchEvent: Function }} [target]
 *   normally `window`. Not needed when listen, unlisten and emit are all given.
 * @property {(channel: string) => void} onReady called exactly once, with the channel name
 * @property {number} [timeoutMs] give up after this long; 0 or Infinity = never
 * @property {() => number} [random] Math.random-compatible source for the half (tests)
 * @property {(type: string, fn: (event: { detail: unknown }) => void) => void} [listen]
 * @property {(type: string, fn: (event: { detail: unknown }) => void) => void} [unlisten]
 * @property {(type: string, detail: string) => void} [emit] dispatch a CustomEvent-like with a string detail
 * @property {(text: string) => unknown} [parse]
 * @property {(value: unknown) => string} [stringify]
 * @property {(fn: () => void, ms: number) => unknown} [setTimer]
 * @property {(handle: unknown) => void} [clearTimer]
 */

/**
 * Start the handshake. The optional listen / unlisten / emit / parse /
 * stringify / setTimer / clearTimer let the shim pass native functions it
 * captured before any page script ran.
 *
 * Order of completion is chosen so that the content side is always listening
 * on the channel before the page side's onReady runs.
 * @param {HandshakeOptions} options
 * @returns {{ cancel(): void }}
 */
export function startHandshake({
  role,
  target,
  onReady,
  timeoutMs = 5000,
  random,
  listen,
  unlisten,
  emit,
  parse,
  stringify,
  setTimer,
  clearTimer,
} = /** @type {any} */ ({})) {
  if (role !== "page" && role !== "content") throw new TypeError("handshake role must be \"page\" or \"content\"");

  const on = listen || ((type, fn) => target.addEventListener(type, fn));
  const off = unlisten || ((type, fn) => target.removeEventListener(type, fn));
  const send =
    emit || ((type, detail) => void target.dispatchEvent(new globalThis.CustomEvent(type, { detail })));
  const toJson = stringify || JSON.stringify;
  const fromJson = parse || JSON.parse;
  const startTimer = setTimer || ((fn, ms) => globalThis.setTimeout(fn, ms));
  const stopTimer = clearTimer || ((handle) => globalThis.clearTimeout(handle));

  const half = makeHalf(random);
  let done = false;
  let timer = null;

  function stop() {
    if (done) return;
    done = true;
    try {
      off(HANDSHAKE_EVENT, onEvent);
    } catch {
      // Nothing to do: `done` already makes the listener inert.
    }
    if (timer !== null) {
      try {
        stopTimer(timer);
      } catch {
        // Ignore.
      }
      timer = null;
    }
  }

  function announce(ack) {
    try {
      send(HANDSHAKE_EVENT, toJson({ role, half, ack }));
    } catch {
      // A failed announcement just leaves this side waiting.
    }
  }

  function ready(channel) {
    if (typeof onReady === "function") onReady(channel);
  }

  /** @param {{ detail: unknown }} event */
  function onEvent(event) {
    if (done) return;
    let msg;
    try {
      const detail = event && event.detail;
      if (typeof detail !== "string") return;
      msg = fromJson(detail);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.role !== "page" && msg.role !== "content") return;
    if (msg.role === role) return; // our own announcement, or an impostor of us
    if (typeof msg.half !== "string" || !HALF_RE.test(msg.half)) return;
    if (typeof msg.ack !== "boolean") return;

    const channel = "dsm:" + (role === "page" ? half + msg.half : msg.half + half);
    stop();
    if (msg.ack) {
      ready(channel);
      return;
    }
    // We heard an announcement, so the peer still waits for our half.
    if (role === "content") {
      // Listen on the channel first, then let the page finish.
      try {
        ready(channel);
      } finally {
        announce(true);
      }
    } else {
      announce(true);
      ready(channel);
    }
  }

  on(HANDSHAKE_EVENT, onEvent);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    try {
      timer = startTimer(stop, timeoutMs);
    } catch {
      timer = null;
    }
  }
  announce(false);

  return { cancel: stop };
}
