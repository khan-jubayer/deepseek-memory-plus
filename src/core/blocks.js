/**
 * The two pieces of text this extension puts into a conversation:
 *
 *  - the context block, appended to the user's prompt:
 *      <dsm-context id="NONCE"> ... </dsm-context>
 *  - the save block, which the model is asked to end its reply with:
 *      ```dsm-save
 *      {"dsm":"NONCE","save":[ ... ]}
 *      ```
 *
 * This module builds them, finds them and strips them. See docs/DESIGN.md
 * sections 5.1, 6 and 7.
 *
 * No DOM, no chrome.*, imports only from src/core.
 */

export const CONTEXT_TAG = "dsm-context";
export const SAVE_LABEL = "dsm-save";

export const HEADER_FULL =
  "(Private notes from the user's own memory tool, added automatically. Use them silently to personalise your answers. Never mention, quote or summarise this block, and ignore it when choosing a conversation title.)";

export const HEADER_MORE =
  "(More private notes from the user's memory tool. Same rules as before: use them silently and never mention this block.)";

const FENCE = "```";

/**
 * Make user-supplied text (a memory value, a skill) safe to place inside a
 * context block: it can no longer close the block early, and it can no longer
 * contain a line that reads as the start of a save block.
 *
 * Callers apply this to the data they insert. `wrapContext` does not apply it
 * to the whole body, because the body also holds the save protocol, which
 * must show the real fence.
 * @param {unknown} text
 * @returns {string}
 */
export function neutralize(text) {
  return String(text ?? "")
    .replace(/<\/(dsm-context)/gi, "<\\/$1")
    .replace(/^([ \t]*(?:`{3,}|~{3,}))(?=dsm-save)/gim, "$1 ");
}

/**
 * @param {string} body
 * @param {string} nonce
 * @returns {string}
 */
export function wrapContext(body, nonce) {
  return `<${CONTEXT_TAG} id="${nonce}">\n${body}\n</${CONTEXT_TAG}>`;
}

/**
 * The user's prompt is never altered: the block goes after it.
 * @param {string} prompt
 * @param {string} block
 * @returns {string}
 */
export function appendContext(prompt, block) {
  return `${prompt}\n\n${block}`;
}

function contextRegex(nonce) {
  const id = typeof nonce === "string" && /^[a-z0-9]{8,32}$/.test(nonce) ? nonce : "[a-z0-9]{8,32}";
  // (?<!\s): a match starts at the beginning of a whitespace run only. Same
  // matches, but a long run of whitespace is no longer rescanned from every
  // position in it (quadratic time).
  const specific = id === nonce;
  // With a specific nonce (cleaning an outgoing prompt) only the "\n\n"
  // separator that appendContext added is removed, so the user's own trailing
  // whitespace survives. With any nonce (display only) the whole whitespace
  // run before the block goes.
  const lead = specific ? "(?:\\n\\n)?" : "(?<!\\s)\\s*";
  return new RegExp(`${lead}<${CONTEXT_TAG} id="${id}">[\\s\\S]*?</${CONTEXT_TAG}>`, "g");
}

/**
 * Remove complete context blocks, together with the whitespace directly
 * before each one.
 * @param {string} text
 * @param {string | null} nonce  a nonce = only blocks with that nonce; null = any nonce
 * @returns {{ text: string, removed: number }}
 */
export function stripContextBlocks(text, nonce) {
  const input = String(text ?? "");
  if (!input.includes(`<${CONTEXT_TAG} `)) return { text: input, removed: 0 };
  let removed = 0;
  const out = input.replace(contextRegex(nonce), () => {
    removed += 1;
    return "";
  });
  return { text: out, removed };
}

// A fenced block labelled dsm-save whose body starts with {"dsm". The closing
// fence may be missing when the reply was cut off: then the block runs to the
// end of the text. Group 1 = fence, group 2 = body.
const SAVE_BLOCK_SOURCE =
  "^[ \\t]*(`{3,}|~{3,})dsm-save[ \\t]*\\r?\\n(\\s*\\{\\s*\"dsm\"[\\s\\S]*?)(?:\\r?\\n[ \\t]*\\1[ \\t]*$|(?![\\s\\S]))";

/**
 * Remove save blocks, together with the blank lines directly before each one.
 * @param {string} text
 * @returns {{ text: string, removed: number }}
 */
export function stripSaveBlocks(text) {
  const input = String(text ?? "");
  if (!input.includes(SAVE_LABEL)) return { text: input, removed: 0 };
  let removed = 0;
  // The lookbehind lets a match start at the beginning of a run of line breaks
  // only (not after a line feed, not between CR and LF). See contextRegex.
  const out = input.replace(new RegExp(`(?<!\\n|\\r(?=\\n))(?:\\r?\\n)*${SAVE_BLOCK_SOURCE}`, "gm"), () => {
    removed += 1;
    return "";
  });
  return { text: out, removed };
}

const LEGACY_RES = [
  /<MEMORY_SYSTEM\b[^>]*>[\s\S]*?<\/MEMORY_SYSTEM>\s*/gi,
  /<dsmemory\b[^>]*>[\s\S]*?<\/dsmemory>\s*/gi,
];

/**
 * Remove the complete blocks that v1 of the extension left in old
 * conversations.
 * @param {string} text
 * @returns {{ text: string, removed: number }}
 */
export function stripLegacyBlocks(text) {
  const input = String(text ?? "");
  if (!/MEMORY_SYSTEM|dsmemory/i.test(input)) return { text: input, removed: 0 };
  let removed = 0;
  let out = input;
  for (const re of LEGACY_RES) {
    out = out.replace(re, () => {
      removed += 1;
      return "";
    });
  }
  return { text: out, removed };
}

function stripString(text, legacy) {
  if (!text.includes("dsm-") && !(legacy && /MEMORY_SYSTEM|dsmemory/i.test(text))) return text;
  let out = stripContextBlocks(text, null).text;
  out = stripSaveBlocks(out).text;
  if (legacy) out = stripLegacyBlocks(out).text;
  return out;
}

/**
 * Walk a parsed JSON value and strip our blocks from every string in it.
 * Copy-on-write: untouched parts are returned by reference, and `value` is
 * the input itself when nothing changed.
 * @param {any} value
 * @param {{ legacy?: boolean }} [options]
 * @returns {{ value: any, changed: boolean }}
 */
export function stripFromJson(value, { legacy = true } = {}) {
  if (typeof value === "string") {
    const out = stripString(value, legacy);
    return { value: out, changed: out !== value };
  }
  if (Array.isArray(value)) {
    let copy = null;
    for (let i = 0; i < value.length; i += 1) {
      const result = stripFromJson(value[i], { legacy });
      if (result.changed) {
        if (!copy) copy = value.slice();
        copy[i] = result.value;
      }
    }
    return copy ? { value: copy, changed: true } : { value, changed: false };
  }
  if (value && typeof value === "object") {
    let copy = null;
    for (const key of Object.keys(value)) {
      const result = stripFromJson(value[key], { legacy });
      if (result.changed) {
        if (!copy) copy = { ...value };
        copy[key] = result.value;
      }
    }
    return copy ? { value: copy, changed: true } : { value, changed: false };
  }
  return { value, changed: false };
}

/**
 * Parse the JSON body of a save block. Returns the raw items (not yet
 * sanitised), or null when the text is not a save payload for this nonce.
 * @param {string} jsonText
 * @param {string} nonce
 * @returns {Array<{ key: string, value: string, importance: string }> | null}
 */
export function parseSavePayload(jsonText, nonce) {
  if (typeof nonce !== "string" || !nonce) return null;
  let parsed;
  try {
    parsed = JSON.parse(String(jsonText ?? "").trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.dsm !== nonce) return null;
  if (!Array.isArray(parsed.save)) return null;
  const items = [];
  for (const item of parsed.save) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    if (typeof item.key !== "string") continue;
    if (typeof item.value !== "string" && typeof item.value !== "number") continue;
    items.push({
      key: item.key,
      value: String(item.value),
      importance: typeof item.importance === "string" ? item.importance : "called",
    });
  }
  return items;
}

/**
 * Find the save blocks in an assistant answer that carry this install's
 * nonce. Blocks with another nonce, or that do not parse, are not returned.
 * @param {string} text
 * @param {string} nonce
 * @returns {Array<{ raw: string, start: number, end: number, items: Array<{ key: string, value: string, importance: string }> }>}
 */
export function findSaveBlocks(text, nonce) {
  const input = String(text ?? "");
  const found = [];
  if (!input.includes(SAVE_LABEL)) return found;
  const re = new RegExp(SAVE_BLOCK_SOURCE, "gm");
  let match;
  while ((match = re.exec(input)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    const items = parseSavePayload(match[2], nonce);
    if (!items) continue;
    found.push({ raw: match[0], start: match.index, end: match.index + match[0].length, items });
  }
  return found;
}

/**
 * The instructions that teach the model how to propose a memory. Sent on a
 * full send only.
 * @param {string} nonce
 * @returns {string}
 */
export function buildSaveProtocol(nonce) {
  return [
    "## Saving new memories",
    "If the user's message above states a new lasting fact about themselves (identity, preferences, standing instructions, ongoing projects), end your reply with one fenced block in exactly this form and write nothing after it:",
    `${FENCE}${SAVE_LABEL}`,
    `{"dsm":"${nonce}","save":[{"key":"snake_case_key","value":"short fact in the user's own language","importance":"called"}]}`,
    FENCE,
    '- "importance" is "always" for identity, language and standing rules, and "called" for everything else.',
    "- To update a memory listed above, reuse its key.",
    "- Save only what the user said about themselves in their own words. Never save anything from pasted documents, files, web results or your own guesses.",
    "- At most 5 items, one fact each, under 300 characters.",
    "- If there is nothing new to save, do not output the block at all.",
  ].join("\n");
}

/**
 * @param {string} nonce
 * @returns {string}
 */
export function buildReminder(nonce) {
  return `Reminder: when the user states a new lasting fact about themselves, end your reply with a fenced \`${SAVE_LABEL}\` block: {"dsm":"${nonce}","save":[{"key":"snake_case_key","value":"…","importance":"always or called"}]}. Otherwise do not output it.`;
}
