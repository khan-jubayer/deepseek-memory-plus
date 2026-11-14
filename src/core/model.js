/**
 * The shapes this extension stores: defaults, normalising of anything read
 * from storage or from a file, migration from v1, backups and imports.
 * See docs/DESIGN.md sections 4.1 to 4.3.
 *
 * Every normaliser returns fresh objects, never throws, and treats its input
 * as untrusted (own properties only; keys such as "__proto__" are harmless).
 *
 * No DOM, no chrome.*, imports only from src/core.
 */

import { fnv1a, sanitizeKey, normalizeImportance, cleanValue } from "./ids.js";

export const SCHEMA_VERSION = 2;

const BACKUP_APP = "deepseek-memory";

const SAVE_MODES = ["ask", "auto", "off"];
const BUDGET_NAMES = ["small", "medium", "large", "all"];
const PILL_POSITIONS = ["bottom-right", "bottom-left", "top-right"];
const SOURCES = ["manual", "model", "import"];
const LOCALE_RE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/;

const MAX_VALUE = 500;
const MAX_LABEL = 40;
const MAX_SKILL_NAME = 80;
const MAX_IMPORT_ITEMS = 500;
const MAX_IMPORT_TEXT = 400000;

/** @typedef {import("./relevance.js").Memory} Memory */

/**
 * @typedef {Object} Settings
 * @property {boolean} enabled
 * @property {"ask" | "auto" | "off"} saveMode
 * @property {"small" | "medium" | "large" | "all"} budget
 * @property {boolean} skipWhenSearch
 * @property {boolean} shareGuard
 * @property {boolean} showPill
 * @property {"bottom-right" | "bottom-left" | "top-right"} pillPosition
 * @property {number} reminderEvery
 * @property {string} locale
 * @property {boolean} syncLocale
 */

/**
 * @typedef {Object} MemoryRecord
 * @property {string} value
 * @property {"always" | "called"} importance
 * @property {string} label
 * @property {boolean} enabled
 * @property {boolean} pinned
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number} lastUsedAt
 * @property {number} useCount
 * @property {"manual" | "model" | "import"} source
 */

/**
 * @typedef {Object} Skill
 * @property {string} id
 * @property {string} name
 * @property {string} usage
 * @property {string} content
 * @property {boolean} active
 * @property {number} updatedAt
 */

/**
 * @typedef {Object} Ledger
 * @property {string} id
 * @property {number} firstAt
 * @property {number} lastAt
 * @property {number} turns
 * @property {number} protocolTurn
 * @property {{ [key: string]: number }} sent
 * @property {{ [skillId: string]: string }} skills
 * @property {boolean} injected
 * @property {boolean} memoryOff
 * @property {string[] | null} labels
 * @property {{ [skillId: string]: boolean }} skillOverrides
 */

/**
 * @typedef {Object} Proposal
 * @property {string} pid
 * @property {string} key
 * @property {string} value
 * @property {"always" | "called"} importance
 * @property {string} label
 * @property {string} sessionId
 * @property {number} at
 * @property {"new" | "update"} kind
 * @property {string | null} previousValue
 * @property {string | null} similarKey
 */

/** @type {Readonly<Settings>} */
export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  saveMode: "ask",
  budget: "medium",
  skipWhenSearch: false,
  shareGuard: true,
  showPill: true,
  pillPosition: "bottom-right",
  reminderEvery: 8,
  locale: "en",
  syncLocale: true,
});

export const EXPORT_PROMPT = [
  "Please export what you remember about me so I can move it to another assistant.",
  "",
  "Go through your stored memories and what you have learned about me from our past conversations: who I am, the language I prefer, standing instructions I gave you, my work, my ongoing projects, and my preferences. Keep my own wording where you can. Do not include anything you are only guessing.",
  "",
  "Reply with one JSON array inside a single code block, and nothing else. Each item is an object with exactly these fields:",
  '- "key": a short lowercase snake_case name for the fact, at most 64 characters, unique in the list (for example "preferred_language")',
  '- "value": the fact itself, one fact per item, at most 300 characters',
  '- "importance": "always" for my identity, my language and rules you should always follow; "called" for everything else',
  "",
  "Example:",
  '[{"key":"preferred_language","value":"Reply in English unless I write in another language.","importance":"always"},{"key":"current_project","value":"Building a recipe app in Flutter.","importance":"called"}]',
].join("\n");

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function has(obj, key) {
  return Object.hasOwn(obj, key);
}

/** Define an own data property, safe for any key including "__proto__". */
function setOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
}

function oneOf(value, allowed, fallback) {
  return typeof value === "string" && allowed.includes(value) ? value : fallback;
}

function bool(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}

/** A finite number >= 0, else the fallback. */
function count(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** A finite number > 0 (a usable timestamp), else the fallback. */
function time(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function cleanLabel(value) {
  if (typeof value !== "string") return "";
  return cleanValue(value.replace(/\s+/g, " "), MAX_LABEL);
}

/**
 * Settings with every field present and valid. Understands v1's
 * `disableMemory` switch.
 * @param {unknown} raw
 * @returns {Settings}
 */
export function normalizeSettings(raw) {
  const src = isObject(raw) ? raw : {};
  const get = (key) => (has(src, key) ? src[key] : undefined);
  let enabled = DEFAULT_SETTINGS.enabled;
  if (typeof get("enabled") === "boolean") enabled = get("enabled");
  else if (get("disableMemory") === true) enabled = false;
  const every = get("reminderEvery");
  const locale = get("locale");
  return {
    enabled,
    saveMode: oneOf(get("saveMode"), SAVE_MODES, DEFAULT_SETTINGS.saveMode),
    budget: oneOf(get("budget"), BUDGET_NAMES, DEFAULT_SETTINGS.budget),
    skipWhenSearch: bool(get("skipWhenSearch"), DEFAULT_SETTINGS.skipWhenSearch),
    shareGuard: bool(get("shareGuard"), DEFAULT_SETTINGS.shareGuard),
    showPill: bool(get("showPill"), DEFAULT_SETTINGS.showPill),
    pillPosition: oneOf(get("pillPosition"), PILL_POSITIONS, DEFAULT_SETTINGS.pillPosition),
    reminderEvery:
      typeof every === "number" && Number.isFinite(every)
        ? Math.max(1, Math.min(100, Math.round(every)))
        : DEFAULT_SETTINGS.reminderEvery,
    locale: typeof locale === "string" && LOCALE_RE.test(locale) ? locale : DEFAULT_SETTINGS.locale,
    syncLocale: bool(get("syncLocale"), DEFAULT_SETTINGS.syncLocale),
  };
}

/**
 * @param {unknown} item
 * @param {number} now
 * @returns {MemoryRecord | null}
 */
function normalizeRecord(item, now) {
  if (!isObject(item)) return null;
  const rawValue = has(item, "value") ? item.value : undefined;
  if (typeof rawValue !== "string" && typeof rawValue !== "number") return null;
  const value = cleanValue(rawValue, MAX_VALUE);
  if (!value) return null;
  const get = (key) => (has(item, key) ? item[key] : undefined);
  const updatedAt = time(get("updatedAt"), time(get("createdAt"), now));
  return {
    value,
    importance: normalizeImportance(get("importance")),
    label: cleanLabel(get("label")),
    enabled: get("enabled") !== false,
    pinned: get("pinned") === true,
    createdAt: time(get("createdAt"), updatedAt),
    updatedAt,
    lastUsedAt: count(get("lastUsedAt")),
    useCount: Math.floor(count(get("useCount"))),
    source: oneOf(get("source"), SOURCES, "import"),
  };
}

/**
 * Memories as a `{ key: MemoryRecord }` map. Accepts the v1 map
 * (`{ key: { value, importance } }`), the v1 array
 * (`[{ key, value, importance }]`) and the v2 map. Keys are sanitised; when
 * two inputs end up with the same key, the more recently updated one wins,
 * and otherwise the first.
 * @param {unknown} raw
 * @param {number} now
 * @returns {{ [key: string]: MemoryRecord }}
 */
export function normalizeMemories(raw, now) {
  const stamp = time(now, Date.now());
  /** @type {{ [key: string]: MemoryRecord }} */
  const out = {};
  const add = (unsafeKey, item) => {
    if (typeof unsafeKey !== "string" && typeof unsafeKey !== "number") return;
    const key = sanitizeKey(unsafeKey);
    if (!key) return;
    const record = normalizeRecord(item, stamp);
    if (!record) return;
    if (has(out, key) && out[key].updatedAt >= record.updatedAt) return;
    setOwn(out, key, record);
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (isObject(item) && has(item, "key")) add(item.key, item);
    }
  } else if (isObject(raw)) {
    for (const [key, item] of Object.entries(raw)) add(key, item);
  }
  return out;
}

/**
 * Fingerprint of what a skill puts into a conversation (name and content).
 * @param {unknown} skill
 * @returns {string}
 */
export function skillHash(skill) {
  const src = isObject(skill) ? skill : {};
  const name = typeof src.name === "string" ? src.name : "";
  const content = typeof src.content === "string" ? src.content : "";
  return fnv1a(`${name}\u0000${content}`);
}

/**
 * Skills as a clean array. Entries without content are dropped. A missing or
 * duplicate id is replaced by one derived from the skill's name and content.
 * @param {unknown} raw
 * @returns {Skill[]}
 */
export function normalizeSkills(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {Skill[]} */
  const out = [];
  const ids = new Set();
  for (const item of raw) {
    if (!isObject(item)) continue;
    const get = (key) => (has(item, key) ? item[key] : undefined);
    const content = typeof get("content") === "string" ? get("content") : "";
    if (content.trim() === "") continue;
    const rawName = typeof get("name") === "string" ? get("name") : typeof get("fileName") === "string" ? get("fileName") : "";
    const name = cleanValue(rawName.replace(/\s+/g, " "), MAX_SKILL_NAME) || "Skill";
    const given = get("id");
    let id = typeof given === "string" || typeof given === "number" ? String(given).trim().slice(0, 64) : "";
    if (!id || id === "__proto__") id = `s_${fnv1a(`${name}\u0000${content}`)}`;
    let unique = id;
    for (let n = 2; ids.has(unique); n += 1) unique = `${id}_${n}`;
    ids.add(unique);
    out.push({
      id: unique,
      name,
      usage: typeof get("usage") === "string" ? get("usage") : "",
      content,
      active: get("active") !== false,
      updatedAt: count(get("updatedAt")),
    });
  }
  return out;
}

/**
 * A conversation ledger with every field present, or null when the input is
 * not a ledger (not an object, or no id).
 * @param {unknown} raw
 * @returns {Ledger | null}
 */
export function normalizeLedger(raw) {
  if (!isObject(raw)) return null;
  const get = (key) => (has(raw, key) ? raw[key] : undefined);
  const id = get("id");
  if (typeof id !== "string" || id === "") return null;

  /** @type {{ [key: string]: number }} */
  const sent = {};
  if (isObject(get("sent"))) {
    for (const [key, value] of Object.entries(get("sent"))) {
      if (typeof value === "number" && Number.isFinite(value)) setOwn(sent, key, value);
    }
  }
  /** @type {{ [id: string]: string }} */
  const skills = {};
  if (isObject(get("skills"))) {
    for (const [key, value] of Object.entries(get("skills"))) {
      if (typeof value === "string") setOwn(skills, key, value);
    }
  }
  /** @type {{ [id: string]: boolean }} */
  const skillOverrides = {};
  if (isObject(get("skillOverrides"))) {
    for (const [key, value] of Object.entries(get("skillOverrides"))) {
      if (typeof value === "boolean") setOwn(skillOverrides, key, value);
    }
  }
  const rawLabels = get("labels");
  const labels = Array.isArray(rawLabels)
    ? [...new Set(rawLabels.filter((label) => typeof label === "string").map(cleanLabel))].filter(Boolean)
    : null;
  const firstAt = count(get("firstAt"));
  return {
    id,
    firstAt,
    lastAt: count(get("lastAt"), firstAt),
    turns: Math.floor(count(get("turns"))),
    protocolTurn: Math.floor(count(get("protocolTurn"))),
    sent,
    skills,
    injected: get("injected") === true,
    memoryOff: get("memoryOff") === true,
    labels,
    skillOverrides,
  };
}

/**
 * Pending proposals as a clean array, without duplicates (by pid).
 * @param {unknown} raw
 * @returns {Proposal[]}
 */
export function normalizeProposals(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {Proposal[]} */
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!isObject(item)) continue;
    const get = (key) => (has(item, key) ? item[key] : undefined);
    const key = sanitizeKey(typeof get("key") === "string" ? get("key") : "");
    const rawValue = get("value");
    const value = typeof rawValue === "string" || typeof rawValue === "number" ? cleanValue(rawValue, MAX_VALUE) : "";
    if (!key || !value) continue;
    const pid = typeof get("pid") === "string" && get("pid") ? get("pid") : fnv1a(`${key}\u0000${value}`);
    if (seen.has(pid)) continue;
    seen.add(pid);
    const previous = get("previousValue");
    const similar = sanitizeKey(typeof get("similarKey") === "string" ? get("similarKey") : "");
    const kind = get("kind") === "update" ? "update" : "new";
    out.push({
      pid,
      key,
      value,
      importance: normalizeImportance(get("importance")),
      label: cleanLabel(get("label")),
      sessionId: typeof get("sessionId") === "string" ? get("sessionId") : "",
      at: count(get("at")),
      kind,
      previousValue: kind === "update" && typeof previous === "string" ? previous : null,
      similarKey: similar || null,
    });
  }
  return out;
}

/**
 * The object written to a backup file. The install nonce is left out on
 * purpose: it is a secret of this install and a restored copy gets its own.
 * @param {{ meta?: any, settings?: any, memories?: any, skills?: any, pending?: any }} parts
 * @param {number} now
 * @returns {object}
 */
export function buildBackup({ meta, settings, memories, skills, pending } = {}, now) {
  const stamp = time(now, Date.now());
  return {
    app: BACKUP_APP,
    schema: SCHEMA_VERSION,
    exportedAt: stamp,
    meta: { installedAt: count(isObject(meta) && has(meta, "installedAt") ? meta.installedAt : 0) },
    settings: normalizeSettings(settings),
    memories: normalizeMemories(memories, stamp),
    skills: normalizeSkills(skills),
    pending: normalizeProposals(pending),
  };
}

/**
 * Read a backup or export file. Understands v2 backups, v1 memory exports
 * (a map or an array of memories) and v1 skill exports (an array of skills).
 * `data` is normalised: for "v2" it is
 * `{ meta, settings, memories, skills, pending, exportedAt }`, for
 * "v1-memories" a memory map, for "v1-skills" a skill array.
 * Errors: "not-text", "not-json", "unsupported-schema", "empty", "unrecognised".
 * @param {unknown} text
 * @returns {{ ok: true, kind: "v2" | "v1-memories" | "v1-skills", data: any } | { ok: false, error: string }}
 */
export function parseBackup(text) {
  if (typeof text !== "string") return { ok: false, error: "not-text" };
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^﻿/, "").trim());
  } catch {
    return { ok: false, error: "not-json" };
  }
  try {
    const now = Date.now();
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) return { ok: false, error: "empty" };
      const objects = parsed.filter(isObject);
      if (objects.some((item) => has(item, "content") && typeof item.content === "string")) {
        const skills = normalizeSkills(parsed);
        return skills.length ? { ok: true, kind: "v1-skills", data: skills } : { ok: false, error: "empty" };
      }
      if (objects.some((item) => has(item, "key") && has(item, "value"))) {
        const memories = normalizeMemories(parsed, now);
        return Object.keys(memories).length
          ? { ok: true, kind: "v1-memories", data: memories }
          : { ok: false, error: "empty" };
      }
      return { ok: false, error: "unrecognised" };
    }
    if (!isObject(parsed)) return { ok: false, error: "unrecognised" };

    const schema = has(parsed, "schema") ? parsed.schema : undefined;
    const looksV2 =
      schema !== undefined ||
      (has(parsed, "app") && parsed.app === BACKUP_APP) ||
      (has(parsed, "memories") && isObject(parsed.memories)) ||
      (has(parsed, "skills") && Array.isArray(parsed.skills));
    if (looksV2) {
      if (schema !== undefined && schema !== SCHEMA_VERSION) return { ok: false, error: "unsupported-schema" };
      const exportedAt = time(has(parsed, "exportedAt") ? parsed.exportedAt : 0, now);
      const meta = has(parsed, "meta") && isObject(parsed.meta) ? parsed.meta : {};
      return {
        ok: true,
        kind: "v2",
        data: {
          meta: { installedAt: count(has(meta, "installedAt") ? meta.installedAt : 0) },
          settings: normalizeSettings(has(parsed, "settings") ? parsed.settings : null),
          memories: normalizeMemories(has(parsed, "memories") ? parsed.memories : null, exportedAt),
          skills: normalizeSkills(has(parsed, "skills") ? parsed.skills : null),
          pending: normalizeProposals(has(parsed, "pending") ? parsed.pending : null),
          exportedAt,
        },
      };
    }

    const values = Object.values(parsed);
    if (values.length === 0) return { ok: false, error: "empty" };
    if (values.some((item) => isObject(item) && has(item, "value"))) {
      const memories = normalizeMemories(parsed, now);
      return Object.keys(memories).length
        ? { ok: true, kind: "v1-memories", data: memories }
        : { ok: false, error: "empty" };
    }
    return { ok: false, error: "unrecognised" };
  } catch {
    return { ok: false, error: "unrecognised" };
  }
}

function sameMemory(a, b) {
  return (
    a.value === b.value &&
    a.importance === b.importance &&
    (a.label ?? "") === (b.label ?? "") &&
    (a.enabled !== false) === (b.enabled !== false) &&
    (a.pinned === true) === (b.pinned === true)
  );
}

function usableRecords(map) {
  const out = [];
  if (!isObject(map)) return out;
  for (const [key, record] of Object.entries(map)) {
    if (isObject(record) && typeof record.value === "string") out.push([key, record]);
  }
  return out;
}

/**
 * Combine an imported memory map with the current one. Returns a new map;
 * neither input is changed.
 *
 * - "merge": keys only in `incoming` are added. For a key in both, an
 *   incoming record that differs and is at least as recent (`updatedAt`)
 *   replaces the current one, keeping the current record's `createdAt`,
 *   `lastUsedAt` and `useCount`; otherwise the current record stays.
 * - "replace": the result holds only the incoming records. The counts say how
 *   they compare with the current ones.
 *
 * @param {{ [key: string]: MemoryRecord }} current
 * @param {{ [key: string]: MemoryRecord }} incoming
 * @param {"merge" | "replace"} mode
 * @returns {{ memories: { [key: string]: MemoryRecord }, added: number, updated: number, unchanged: number }}
 */
export function mergeMemories(current, incoming, mode) {
  const replace = mode === "replace";
  /** @type {{ [key: string]: MemoryRecord }} */
  const memories = {};
  /** @type {{ [key: string]: MemoryRecord }} */
  const existing = {};
  for (const [key, record] of usableRecords(current)) {
    setOwn(existing, key, record);
    if (!replace) setOwn(memories, key, { ...record });
  }
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  for (const [key, record] of usableRecords(incoming)) {
    if (!has(existing, key)) {
      added += 1;
      setOwn(memories, key, { ...record });
      continue;
    }
    const old = existing[key];
    if (sameMemory(old, record)) {
      unchanged += 1;
      if (replace) setOwn(memories, key, { ...record });
      continue;
    }
    if (replace) {
      updated += 1;
      setOwn(memories, key, { ...record });
    } else if (count(record.updatedAt) >= count(old.updatedAt)) {
      updated += 1;
      setOwn(memories, key, {
        ...record,
        createdAt: time(old.createdAt, record.createdAt),
        lastUsedAt: count(old.lastUsedAt),
        useCount: count(old.useCount),
      });
    } else {
      unchanged += 1;
    }
  }
  return { memories, added, updated, unchanged };
}

/** End index (exclusive) of the JSON array starting at `start`, or -1. */
function arrayEnd(text, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function exportItems(parsed) {
  let list = parsed;
  if (isObject(parsed)) {
    list = null;
    for (const name of ["memories", "save", "items", "data"]) {
      if (has(parsed, name) && Array.isArray(parsed[name])) {
        list = parsed[name];
        break;
      }
    }
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!isObject(item) || !has(item, "key") || !has(item, "value")) continue;
    if (typeof item.key !== "string") continue;
    if (typeof item.value !== "string" && typeof item.value !== "number") continue;
    const key = sanitizeKey(item.key);
    const value = cleanValue(item.value, MAX_VALUE);
    if (!key || !value || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, value, importance: normalizeImportance(has(item, "importance") ? item.importance : "") });
    if (out.length >= MAX_IMPORT_ITEMS) break;
  }
  return out;
}

/**
 * Read the JSON array another assistant produced for EXPORT_PROMPT. The array
 * may sit inside a markdown code fence or between other text. Items are
 * sanitised; a repeated key keeps its first item. Returns [] when nothing
 * usable is found.
 * @param {unknown} text
 * @returns {Array<{ key: string, value: string, importance: "always" | "called" }>}
 */
export function parseAssistantExport(text) {
  if (typeof text !== "string") return [];
  const input = text.slice(0, MAX_IMPORT_TEXT).replace(/^﻿/, "");
  const candidates = [input.trim()];
  const fence = /(?:```|~~~)[^\n]*\n([\s\S]*?)(?:```|~~~)/g;
  let match;
  while ((match = fence.exec(input)) !== null) candidates.push(match[1].trim());
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const items = exportItems(JSON.parse(candidate));
      if (items.length) return items;
    } catch {
      // Not JSON on its own; try the next candidate.
    }
  }
  let tries = 0;
  for (let at = input.indexOf("["); at !== -1 && tries < 200; at = input.indexOf("[", at + 1)) {
    const end = arrayEnd(input, at);
    if (end === -1) continue;
    tries += 1;
    try {
      const items = exportItems(JSON.parse(input.slice(at, end)));
      if (items.length) return items;
    } catch {
      // Not an array of memories; keep looking.
    }
  }
  return [];
}
