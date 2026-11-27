/**
 * What the extension knows about chat.deepseek.com's URLs. Everything here
 * comes from docs/SITE-NOTES.md; when the site changes, update that file
 * first and then this one.
 *
 * No DOM, no chrome.*, no imports.
 */

/** The date of the site observation this file was written against. */
export const SITE_NOTES_DATE = "2026-11-13";

/** Used to resolve relative URLs when the caller gives no base. */
const DEFAULT_BASE = "https://chat.deepseek.com/";

/** @typedef {"completion" | "edit" | "regenerate" | "continue" | "resume" | "history" | "share"} UrlKind */

/** @type {Record<string, UrlKind>} */
const PATH_KINDS = {
  "/api/v0/chat/completion": "completion",
  "/api/v0/chat/edit_message": "edit",
  "/api/v0/chat/regenerate": "regenerate",
  "/api/v0/chat/continue": "continue",
  "/api/v0/chat/resume_stream": "resume",
  "/api/v0/chat/history_messages": "history",
  "/api/v0/share/create": "share",
};

const STREAM_KINDS = ["completion", "edit", "regenerate", "continue", "resume"];

const SESSION_PATH_RE = /^\/a\/[^/]+\/s\/([^/?#]+)/;

/**
 * Classify a request URL. Only URLs on the same origin as `base` (the page's
 * own address; chat.deepseek.com when omitted) are classified, and only the
 * exact paths listed in SITE-NOTES. Query strings and fragments are ignored.
 * Never throws: anything unknown or unparsable is null.
 * @param {unknown} url    string or URL object; relative or absolute
 * @param {unknown} [base] string or URL object, normally location.href
 * @returns {UrlKind | null}
 */
export function classifyUrl(url, base) {
  try {
    if (url === null || url === undefined || url === "") return null;
    const origin = new URL(base === null || base === undefined || base === "" ? DEFAULT_BASE : String(base));
    const target = new URL(String(url), origin);
    if (target.origin !== origin.origin) return null;
    const path = target.pathname;
    return Object.prototype.hasOwnProperty.call(PATH_KINDS, path) ? PATH_KINDS[path] : null;
  } catch {
    return null;
  }
}

/**
 * True for the request kinds that answer with a reply stream.
 * @param {unknown} kind
 * @returns {boolean}
 */
export function isStreamKind(kind) {
  return typeof kind === "string" && STREAM_KINDS.includes(kind);
}

/**
 * True when a request body says the reply may draw on text that is not the
 * user's own: web search is switched on, or files are attached. A reply to
 * such a request can carry instructions from that outside text, so a memory
 * it proposes is never saved without asking.
 * Never throws: anything unreadable is false.
 * @param {unknown} body  raw JSON request body
 * @returns {boolean}
 */
export function carriesOutsideText(body) {
  if (typeof body !== "string" || body === "") return false;
  try {
    const parsed = JSON.parse(body);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const has = (key) => Object.prototype.hasOwnProperty.call(parsed, key);
    if (has("search_enabled") && parsed.search_enabled === true) return true;
    return has("ref_file_ids") && Array.isArray(parsed.ref_file_ids) && parsed.ref_file_ids.length > 0;
  } catch {
    return false;
  }
}

/**
 * The conversation id of a page path such as `/a/chat/s/<id>`, or null on
 * the new-chat route and anywhere else.
 * @param {unknown} pathname
 * @returns {string | null}
 */
export function sessionIdFromPath(pathname) {
  if (typeof pathname !== "string") return null;
  const match = SESSION_PATH_RE.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]) || null;
  } catch {
    return match[1];
  }
}
