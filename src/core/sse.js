/**
 * Rebuild the assistant's answer from the raw text of a reply stream.
 *
 * The stream is server-sent events. Unnamed events are JSON deltas that patch
 * one message object; the rules are in docs/SITE-NOTES.md ("The reply
 * stream") and docs/DESIGN.md section 6.1. Two older shapes are also read:
 * a string at `response.content`, and `{"choices":[{"delta":{"content"}}]}`.
 *
 * Nothing here throws on bad input: whatever cannot be understood is counted
 * in `errors` and skipped.
 *
 * No DOM, no chrome.*, no imports.
 */

/** Upper bound on the delta payload that is applied to one message. */
const MAX_TOTAL_CHARS = 4 * 1024 * 1024;
/** Upper bound on one buffered line, and on the data of one event. */
const MAX_EVENT_CHARS = MAX_TOTAL_CHARS;
const MAX_BATCH_DEPTH = 8;

const ANSWER_TYPES = new Set(["RESPONSE", "TEMPLATE_RESPONSE"]);
const THINK_TYPES = new Set(["THINK"]);
const FORBIDDEN_PARTS = new Set(["__proto__", "constructor", "prototype"]);
const IGNORED_FIELDS = new Set(["id", "retry"]);
const INDEX_RE = /^-?\d+$/;

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isContainer = (value) => value !== null && typeof value === "object";

/**
 * @typedef {object} Result
 * @property {boolean} ok        a message shape was recognised and the size cap was not hit
 * @property {string} answer     RESPONSE and TEMPLATE_RESPONSE fragments, in order, joined by "\n"
 * @property {string} thinking   THINK fragments, joined by "\n" (never part of `answer`)
 * @property {boolean} finished  the stream said it was complete (`finish` event, or a legacy `[DONE]`)
 * @property {"patch" | "legacy" | "unknown"} format
 * @property {number} events     events read so far, named and unnamed
 * @property {number} errors     lines, events and deltas that could not be used
 */

/**
 * @param {string} path
 * @returns {string[] | null}  null when the path names a forbidden property
 */
function splitPath(path) {
  const parts = [];
  for (const part of path.split("/")) {
    if (part === "") continue;
    if (FORBIDDEN_PARTS.has(part)) return null;
    parts.push(part);
  }
  return parts;
}

/**
 * Resolve an array index, negative counting from the end.
 * @param {any[]} arr
 * @param {string} part
 * @param {boolean} allowEnd  accept index === length (one past the end)
 * @returns {number}  -1 when the part is not a usable index
 */
function arrayIndex(arr, part, allowEnd) {
  if (!INDEX_RE.test(part)) return -1;
  let index = Number(part);
  if (index < 0) index += arr.length;
  if (index < 0 || index > arr.length || (index === arr.length && !allowEnd)) return -1;
  return index;
}

/**
 * Walk to the container that holds the last path part, creating missing
 * plain objects on the way (never array slots).
 * @param {object} root
 * @param {string[]} parts
 * @returns {object | any[] | null}
 */
function walkToParent(root, parts) {
  let node = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    let next;
    if (Array.isArray(node)) {
      const index = arrayIndex(node, part, false);
      if (index === -1) return null;
      next = node[index];
    } else if (hasOwn(node, part)) {
      next = node[part];
    } else {
      next = INDEX_RE.test(parts[i + 1]) ? [] : {};
      node[part] = next;
    }
    if (!isContainer(next)) return null;
    node = next;
  }
  return node;
}

/**
 * Apply one SET or APPEND.
 * @param {{ root: object }} doc
 * @param {string[]} parts
 * @param {"SET" | "APPEND"} op
 * @param {any} value
 * @returns {boolean} false when the delta does not fit the message
 */
function applyOp(doc, parts, op, value) {
  if (parts.length === 0) {
    // Rule 5: a delta with no path carries the whole message.
    if (op !== "SET" || !isContainer(value) || Array.isArray(value)) return false;
    doc.root = value;
    return true;
  }
  const parent = walkToParent(doc.root, parts);
  if (!parent) return false;
  const last = parts[parts.length - 1];
  const parentIsArray = Array.isArray(parent);

  if (op === "SET") {
    if (parentIsArray) {
      const index = arrayIndex(parent, last, true);
      if (index === -1) return false;
      parent[index] = value;
    } else {
      parent[last] = value;
    }
    return true;
  }

  // APPEND
  let index = -1;
  let exists;
  if (parentIsArray) {
    index = arrayIndex(parent, last, true);
    if (index === -1) return false;
    exists = index < parent.length;
  } else {
    exists = hasOwn(parent, last);
  }
  const key = parentIsArray ? index : last;
  const target = exists ? parent[key] : undefined;

  if (Array.isArray(target)) {
    if (Array.isArray(value)) target.push(...value);
    else target.push(value);
    return true;
  }
  if (Array.isArray(value)) {
    if (parentIsArray) {
      // An index into an array that does not hold an array: splice there.
      parent.splice(index, 0, ...value);
      return true;
    }
    if (target === undefined || target === null) {
      parent[key] = value.slice();
      return true;
    }
    return false;
  }
  if (typeof value === "string") {
    if (typeof target === "string") parent[key] = target + value;
    else if (target === undefined || target === null) parent[key] = value;
    else return false;
    return true;
  }
  return false;
}

/**
 * @returns {{ feed(text: string): void, finish(): Result, snapshot(): Result }}
 */
export function createStreamAssembler() {
  // Line reader.
  let buffer = "";
  let scanFrom = 0; // buffer[0..scanFrom) is known to hold no line terminator
  let skippingLine = false;
  let atStart = true;
  // Event being read.
  let eventName = "";
  let dataLines = [];
  let dataChars = 0;
  let eventDropped = false;
  // Delta parser state (rule 1).
  let lastOp = "SET";
  let lastPath = "";
  // The message.
  const doc = { root: {} };
  let choiceAnswer = "";
  let choiceThinking = "";
  let sawChoices = false;
  let applied = 0;
  let overflow = false;
  // Counters.
  let events = 0;
  let errors = 0;
  let finished = false;
  let closed = false;

  /**
   * @param {any} delta
   * @param {{ op: string, path: string }} state
   * @param {string} prefix
   * @param {number} depth
   */
  function applyDelta(delta, state, prefix, depth) {
    if (!isContainer(delta) || Array.isArray(delta) || !hasOwn(delta, "v")) {
      errors += 1;
      return;
    }
    if (hasOwn(delta, "o")) {
      if (delta.o !== "SET" && delta.o !== "APPEND" && delta.o !== "BATCH") {
        errors += 1;
        return;
      }
      state.op = delta.o;
    }
    if (hasOwn(delta, "p")) {
      if (typeof delta.p !== "string") {
        errors += 1;
        return;
      }
      state.path = delta.p;
    }
    const fullPath = prefix ? `${prefix}/${state.path}` : state.path;

    if (state.op === "BATCH") {
      if (!Array.isArray(delta.v) || depth >= MAX_BATCH_DEPTH) {
        errors += 1;
        return;
      }
      for (const item of delta.v) {
        // Rule 2: every item starts from a fresh parser.
        applyDelta(item, { op: "SET", path: "" }, fullPath, depth + 1);
      }
      return;
    }

    const parts = splitPath(fullPath);
    if (!parts || !applyOp(doc, parts, state.op, delta.v)) errors += 1;
  }

  /** @param {any} parsed */
  function applyChoices(parsed) {
    sawChoices = true;
    for (const choice of parsed.choices) {
      if (!isContainer(choice)) continue;
      const delta = isContainer(choice.delta) ? choice.delta : choice.message;
      if (!isContainer(delta)) continue;
      if (typeof delta.content === "string") choiceAnswer += delta.content;
      if (typeof delta.reasoning_content === "string") choiceThinking += delta.reasoning_content;
    }
  }

  function dispatch() {
    const name = eventName;
    const lines = dataLines;
    const dropped = eventDropped;
    eventName = "";
    dataLines = [];
    dataChars = 0;
    eventDropped = false;
    if (name === "" && lines.length === 0 && !dropped) return;
    events += 1;
    if (dropped) return;

    if (name !== "" && name !== "message") {
      // ready, update_session, title, close, hint, toast, ...: nothing to rebuild.
      if (name === "finish") finished = true;
      return;
    }

    const data = lines.join("\n");
    const trimmed = data.trim();
    if (trimmed === "[DONE]") {
      finished = true;
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      errors += 1;
      return;
    }
    if (!isContainer(parsed) || Array.isArray(parsed)) {
      errors += 1;
      return;
    }
    if (overflow) return;
    applied += data.length;
    if (applied > MAX_TOTAL_CHARS) {
      overflow = true;
      errors += 1;
      return;
    }
    if (!hasOwn(parsed, "v") && Array.isArray(parsed.choices)) {
      applyChoices(parsed);
      return;
    }
    const state = { op: lastOp, path: lastPath };
    applyDelta(parsed, state, "", 0);
    lastOp = state.op;
    lastPath = state.path;
  }

  /** @param {string} line  one line, without its terminator */
  function handleLine(line) {
    if (atStart) {
      atStart = false;
      if (line.charCodeAt(0) === 0xfeff) line = line.slice(1);
    }
    if (line === "") {
      dispatch();
      return;
    }
    if (line[0] === ":") return; // comment / keep-alive
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value[0] === " ") value = value.slice(1);

    if (field === "data") {
      dataChars += value.length + 1;
      if (dataChars > MAX_EVENT_CHARS) {
        if (!eventDropped) errors += 1;
        eventDropped = true;
        dataLines = [];
        return;
      }
      if (!eventDropped) dataLines.push(value);
    } else if (field === "event") {
      eventName = value.trim();
    } else if (!IGNORED_FIELDS.has(field)) {
      errors += 1;
    }
  }

  /** @param {boolean} final  true = no more text will come */
  function drain(final) {
    let pos = 0;
    const len = buffer.length;
    while (pos < len) {
      let end = -1;
      let next = -1;
      for (let i = Math.max(pos, scanFrom); i < len; i += 1) {
        const code = buffer.charCodeAt(i);
        if (code === 10) {
          end = i;
          next = i + 1;
          break;
        }
        if (code === 13) {
          // A lone \r at the very end may be the first half of \r\n.
          if (i + 1 === len && !final) break;
          end = i;
          next = buffer.charCodeAt(i + 1) === 10 ? i + 2 : i + 1;
          break;
        }
      }
      if (end === -1) break;
      if (skippingLine) skippingLine = false;
      else handleLine(buffer.slice(pos, end));
      pos = next;
      scanFrom = 0;
    }
    buffer = buffer.slice(pos);
    scanFrom = buffer.charCodeAt(buffer.length - 1) === 13 ? buffer.length - 1 : buffer.length;
    if (final) {
      if (buffer !== "" && !skippingLine) handleLine(buffer);
      buffer = "";
      scanFrom = 0;
      skippingLine = false;
      dispatch();
    } else if (buffer.length > MAX_EVENT_CHARS) {
      // One endless line: drop it up to its terminator.
      const keepCr = buffer.charCodeAt(buffer.length - 1) === 13;
      buffer = keepCr ? "\r" : "";
      scanFrom = 0;
      if (!skippingLine) errors += 1;
      skippingLine = true;
    }
  }

  /** @returns {Result} */
  function snapshot() {
    let answer = "";
    let thinking = "";
    /** @type {"patch" | "legacy" | "unknown"} */
    let format = "unknown";
    try {
      const root = doc.root;
      const response =
        isContainer(root) && hasOwn(root, "response") && isContainer(root.response) ? root.response : null;
      const fragments = response && hasOwn(response, "fragments") ? response.fragments : null;
      if (Array.isArray(fragments)) {
        format = "patch";
        const answers = [];
        const thoughts = [];
        for (const fragment of fragments) {
          if (!isContainer(fragment) || typeof fragment.content !== "string") continue;
          if (ANSWER_TYPES.has(fragment.type)) answers.push(fragment.content);
          else if (THINK_TYPES.has(fragment.type)) thoughts.push(fragment.content);
        }
        answer = answers.join("\n");
        thinking = thoughts.join("\n");
      } else if (response && hasOwn(response, "content") && typeof response.content === "string") {
        format = "legacy";
        answer = response.content;
        if (hasOwn(response, "thinking_content") && typeof response.thinking_content === "string") {
          thinking = response.thinking_content;
        }
      } else if (sawChoices) {
        format = "legacy";
        answer = choiceAnswer;
        thinking = choiceThinking;
      }
    } catch {
      answer = "";
      thinking = "";
      format = "unknown";
    }
    return {
      ok: format !== "unknown" && !overflow,
      answer,
      thinking,
      finished,
      format,
      events,
      errors,
    };
  }

  return {
    /**
     * Add the next piece of raw stream text. Pieces may be cut anywhere.
     * @param {string} text
     */
    feed(text) {
      if (closed) return;
      if (typeof text !== "string") {
        if (text !== null && text !== undefined) errors += 1;
        return;
      }
      if (text === "") return;
      try {
        buffer += text;
        drain(false);
      } catch {
        errors += 1;
        buffer = "";
        scanFrom = 0;
      }
    },

    /**
     * The stream has ended: read whatever is still buffered and return the
     * result. Later calls to `feed` are ignored.
     * @returns {Result}
     */
    finish() {
      if (!closed) {
        closed = true;
        try {
          drain(true);
        } catch {
          errors += 1;
          buffer = "";
        }
      }
      return snapshot();
    },

    snapshot,
  };
}
