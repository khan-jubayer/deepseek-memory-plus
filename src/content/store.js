/**
 * State and persistence for the content script (isolated world).
 *
 * Everything the extension knows lives here and in chrome.storage.local.
 * Nothing in this file is ever handed to the page. See docs/DESIGN.md
 * sections 4 and 10.
 */

import { makeNonce, isValidNonce } from "../core/ids.js";
import {
  SCHEMA_VERSION,
  DEFAULT_SETTINGS,
  normalizeSettings,
  normalizeMemories,
  normalizeSkills,
  normalizeLedger,
  normalizeProposals,
} from "../core/model.js";

export const KEYS = {
  meta: "dsm_meta",
  settings: "dsm_settings",
  memories: "dsm_memories",
  skills: "dsm_skills",
  pending: "dsm_pending",
  seen: "dsm_seen",
};
export const SESSION_PREFIX = "dsm_sess:";

const MAX_SESSIONS = 300;
const MAX_SEEN = 1000;
const LEGACY_DB = "DeepSeekMemoryDB";

/**
 * @typedef {object} StoreState
 * @property {boolean} ready
 * @property {{ schema: number, nonce: string, installedAt: number, legacyIdbImported: boolean }} meta
 * @property {object} settings
 * @property {Object<string, object>} memories
 * @property {object[]} skills
 * @property {object[]} pending
 * @property {string[]} seen
 * @property {Object<string, object>} sessions
 */

/** @type {StoreState} */
export const state = {
  ready: false,
  meta: { schema: SCHEMA_VERSION, nonce: "", installedAt: 0, legacyIdbImported: false },
  settings: { ...DEFAULT_SETTINGS },
  memories: {},
  skills: [],
  pending: [],
  seen: [],
  sessions: {},
};

const listeners = new Set();
let queue = Promise.resolve();

/** True while the extension context is still valid (false after an update or reload of the extension). */
export function isAlive() {
  try {
    return Boolean(chrome.runtime && chrome.runtime.id);
  } catch {
    return false;
  }
}

/**
 * Subscribe to state changes. The callback receives the name of the part
 * that changed ("settings", "memories", "skills", "pending", "sessions", "ready").
 * @param {(part: string) => void} fn
 * @returns {() => void} unsubscribe
 */
export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify(part) {
  for (const fn of [...listeners]) {
    try {
      fn(part);
    } catch {
      // A broken listener must not break the store.
    }
  }
}

function normalizeMeta(raw) {
  const meta = raw && typeof raw === "object" ? raw : {};
  return {
    schema: SCHEMA_VERSION,
    nonce: isValidNonce(meta.nonce) ? meta.nonce : makeNonce(12),
    installedAt: Number(meta.installedAt) > 0 ? Number(meta.installedAt) : Date.now(),
    legacyIdbImported: Boolean(meta.legacyIdbImported),
  };
}

function normalizeSeen(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x) => typeof x === "string" && x).slice(-MAX_SEEN);
}

function normalizePart(part, raw) {
  switch (part) {
    case "meta":
      return normalizeMeta(raw);
    case "settings":
      return normalizeSettings(raw);
    case "memories":
      return normalizeMemories(raw, Date.now());
    case "skills":
      return normalizeSkills(raw);
    case "pending":
      return normalizeProposals(raw);
    case "seen":
      return normalizeSeen(raw);
    default:
      return raw;
  }
}

/** Load everything, migrate a v1 install in place, and start following other tabs. */
export async function init() {
  const all = await chrome.storage.local.get(null);
  const firstRun = !all[KEYS.meta];

  state.meta = normalizeMeta(all[KEYS.meta]);
  state.settings = normalizeSettings(all[KEYS.settings]);
  state.memories = normalizeMemories(all[KEYS.memories], Date.now());
  state.skills = normalizeSkills(all[KEYS.skills]);
  state.pending = normalizeProposals(all[KEYS.pending]);
  state.seen = normalizeSeen(all[KEYS.seen]);

  const sessions = {};
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(SESSION_PREFIX)) continue;
    const ledger = normalizeLedger(value);
    if (ledger) sessions[ledger.id] = ledger;
  }
  state.sessions = sessions;

  if (firstRun) {
    // Write the migrated shapes back once so every tab agrees on them.
    await chrome.storage.local.set({
      [KEYS.meta]: state.meta,
      [KEYS.settings]: state.settings,
      [KEYS.memories]: state.memories,
      [KEYS.skills]: state.skills,
    });
  }

  await pruneSessions();

  chrome.storage.onChanged.addListener(onStorageChanged);
  state.ready = true;
  notify("ready");

  if (!state.meta.legacyIdbImported) {
    importLegacyIdb().catch(() => {});
  }
}

function onStorageChanged(changes, area) {
  if (area !== "local") return;
  for (const [key, change] of Object.entries(changes)) {
    if (key.startsWith(SESSION_PREFIX)) {
      const id = key.slice(SESSION_PREFIX.length);
      const ledger = normalizeLedger(change.newValue);
      if (ledger) state.sessions[id] = ledger;
      else delete state.sessions[id];
      notify("sessions");
      continue;
    }
    const part = Object.keys(KEYS).find((name) => KEYS[name] === key);
    if (!part) continue;
    state[part] = normalizePart(part, change.newValue);
    notify(part);
  }
}

/**
 * Change one stored part. Reads the latest value from storage first, so
 * changes made in another tab are not lost, then applies `fn` and writes.
 * All updates go through one queue.
 * @param {"meta"|"settings"|"memories"|"skills"|"pending"|"seen"} part
 * @param {(current: any) => any} fn  returns the new value (may mutate and return its argument)
 * @returns {Promise<any>} the stored value
 */
export function update(part, fn) {
  const run = async () => {
    const key = KEYS[part];
    if (!key) throw new Error(`Unknown store part: ${part}`);
    const stored = await chrome.storage.local.get(key);
    const current = normalizePart(part, stored[key]);
    const next = normalizePart(part, fn(current));
    await chrome.storage.local.set({ [key]: next });
    state[part] = next;
    notify(part);
    return next;
  };
  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
}

/**
 * Store a conversation ledger. The in-memory copy is updated at once so the
 * next send sees it; the write to disk follows.
 * @param {object} ledger
 */
export function putSession(ledger) {
  const normal = normalizeLedger(ledger);
  if (!normal) return Promise.resolve();
  state.sessions[normal.id] = normal;
  notify("sessions");
  const run = () => chrome.storage.local.set({ [SESSION_PREFIX + normal.id]: normal });
  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
}

async function pruneSessions() {
  const ids = Object.keys(state.sessions);
  if (ids.length <= MAX_SESSIONS) return;
  ids.sort((a, b) => (state.sessions[a].lastAt || 0) - (state.sessions[b].lastAt || 0));
  const drop = ids.slice(0, ids.length - MAX_SESSIONS);
  for (const id of drop) delete state.sessions[id];
  await chrome.storage.local.remove(drop.map((id) => SESSION_PREFIX + id));
}

/** Forget what was sent in every conversation (memories become eligible to be sent again). */
export async function clearSessions() {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((key) => key.startsWith(SESSION_PREFIX));
  if (keys.length) await chrome.storage.local.remove(keys);
  state.sessions = {};
  notify("sessions");
}

/** Remember that a proposal was handled, so it is never offered again. */
export function markSeen(pids) {
  const list = Array.isArray(pids) ? pids : [pids];
  return update("seen", (seen) => {
    const set = new Set(seen);
    for (const pid of list) if (pid) set.add(pid);
    return [...set].slice(-MAX_SEEN);
  });
}

// ── v1 leftovers ──────────────────────────────────────────────────────────

async function legacyDbExists() {
  try {
    if (typeof indexedDB === "undefined" || typeof indexedDB.databases !== "function") return false;
    const list = await indexedDB.databases();
    return list.some((db) => db && db.name === LEGACY_DB);
  } catch {
    return false;
  }
}

function readLegacyMemories() {
  return new Promise((resolve) => {
    let request;
    try {
      request = indexedDB.open(LEGACY_DB);
    } catch {
      resolve([]);
      return;
    }
    request.onerror = () => resolve([]);
    request.onblocked = () => resolve([]);
    request.onsuccess = () => {
      const db = request.result;
      try {
        if (!db.objectStoreNames.contains("memories")) {
          db.close();
          resolve([]);
          return;
        }
        const all = db.transaction("memories", "readonly").objectStore("memories").getAll();
        all.onsuccess = () => {
          db.close();
          resolve(Array.isArray(all.result) ? all.result : []);
        };
        all.onerror = () => {
          db.close();
          resolve([]);
        };
      } catch {
        db.close();
        resolve([]);
      }
    };
  });
}

/**
 * v1 kept memories in an IndexedDB database inside the page's origin. Copy
 * them in once. Keys that already exist here win. The old database is left
 * in place; `deleteLegacyDb` removes it when the user asks.
 */
async function importLegacyIdb() {
  if (await legacyDbExists()) {
    const records = await readLegacyMemories();
    if (records.length) {
      const incoming = normalizeMemories(
        records.map((r) => ({ key: r.key, value: r.value, importance: r.importance, updatedAt: r.updatedAt })),
        Date.now()
      );
      await update("memories", (current) => {
        for (const [key, record] of Object.entries(incoming)) {
          if (!Object.prototype.hasOwnProperty.call(current, key)) current[key] = record;
        }
        return current;
      });
    }
  }
  await update("meta", (meta) => ({ ...meta, legacyIdbImported: true }));
}

/** @returns {Promise<boolean>} whether the v1 database is still present */
export function hasLegacyDb() {
  return legacyDbExists();
}

/** Delete v1's database from the page origin. */
export function deleteLegacyDb() {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.deleteDatabase(LEGACY_DB);
      request.onsuccess = () => resolve(true);
      request.onerror = () => resolve(false);
      request.onblocked = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

/** Replace everything from a backup (used by the Backup tab). */
export async function replaceAll({ settings, memories, skills, pending }) {
  if (settings) await update("settings", () => settings);
  if (memories) await update("memories", () => memories);
  if (skills) await update("skills", () => skills);
  if (pending) await update("pending", () => pending);
}
