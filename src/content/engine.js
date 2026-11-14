/**
 * The engine: answers the page shim's calls, decides what is added to an
 * outgoing message, reads the reply stream for proposed memories, and keeps
 * the activity log and the health state. See docs/DESIGN.md sections 5 to 10.
 *
 * Every bridge handler is synchronous and must never throw: `null` means
 * "do nothing" and the shim then behaves like the unmodified site.
 */

import * as store from "./store.js";
import { startHandshake } from "../core/handshake.js";
import { planSend, newLedger } from "../core/planner.js";
import { createStreamAssembler } from "../core/sse.js";
import { extractProposals, classifyProposal, proposalId } from "../core/proposals.js";
import { stripFromJson } from "../core/blocks.js";
import { sessionIdFromPath, isStreamKind } from "../core/site.js";
import { sanitizeKey, cleanValue, normalizeImportance } from "../core/ids.js";

const MAX_ACTIVITY = 30;
const MAX_REQUESTS = 40;
const SHARE_QUESTION =
  "This chat contains private notes that DeepSeek Memory added to your messages (your memories and skills). Anyone with the share link may be able to read them.\n\nShare anyway?";

/** Live state for the UI. Never written to disk. */
export const live = {
  connected: false,
  /** @type {Array<object>} newest first */
  activity: [],
  /** How many replies in a row ended with no readable answer. */
  unreadable: 0,
  /** True after a completion/edit request had no usable prompt. */
  formatProblem: false,
  /** Controls chosen before the conversation exists (new chat page). */
  draft: emptyDraft(),
  /** Last auto-saved batch, for Undo. */
  lastAutoSave: null,
};

function emptyDraft() {
  return { memoryOff: false, labels: null, skillOverrides: {} };
}

const listeners = new Set();
/** @type {Map<string, { kind: string, sessionId: string | null, capture: boolean, assembler: any }>} */
const requests = new Map();
/** @type {Map<string, string[]>} last prompts per conversation, memory only */
const recentPrompts = new Map();

let channelOut = "";
let handshake = null;

/**
 * @param {(what: string, detail?: any) => void} fn  what = "activity" | "health" | "chat" | "proposal" | "autosave"
 * @returns {() => void}
 */
export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(what, detail) {
  for (const fn of [...listeners]) {
    try {
      fn(what, detail);
    } catch {
      // ignore
    }
  }
}

// ── Health ────────────────────────────────────────────────────────────────

/** @returns {{ level: "green" | "amber" | "red", message: string }} */
export function health() {
  if (!store.isAlive()) return { level: "red", message: "The extension was updated. Reload the tab." };
  if (!live.connected) return { level: "red", message: "Not connected to the page. Reload the tab." };
  if (live.formatProblem || live.unreadable >= 2) {
    return { level: "amber", message: "DeepSeek may have changed its format. Memory may not be working." };
  }
  return { level: "green", message: "Working." };
}

// ── Bridge ────────────────────────────────────────────────────────────────

/** Start the handshake with the page shim. Call once, as early as possible. */
export function connect() {
  if (handshake) return;
  handshake = startHandshake({
    role: "content",
    target: window,
    onReady(channel) {
      channelOut = `${channel}:a`;
      window.addEventListener(`${channel}:q`, onCall);
      live.connected = true;
      emit("health");
    },
  });
}

function onCall(event) {
  let reply = null;
  try {
    const msg = JSON.parse(event.detail);
    reply = handle(msg);
  } catch {
    reply = null;
  }
  if (reply === null || reply === undefined) return;
  try {
    window.dispatchEvent(new CustomEvent(channelOut, { detail: JSON.stringify(reply) }));
  } catch {
    // The shim treats silence as "do nothing".
  }
}

function handle(msg) {
  if (!msg || typeof msg !== "object") return null;
  switch (msg.t) {
    case "hello":
      return { ok: true };
    case "send":
      return onSend(msg);
    case "chunk":
      onChunk(msg);
      return null;
    case "end":
      onEnd(msg);
      return null;
    case "history":
      return onHistory(msg);
    case "share":
      return onShare(msg);
    default:
      return null;
  }
}

function usable() {
  return store.state.ready && store.isAlive();
}

function remember(id, entry) {
  requests.set(String(id), entry);
  if (requests.size > MAX_REQUESTS) {
    const oldest = requests.keys().next().value;
    requests.delete(oldest);
  }
}

function captureAllowed(sessionId) {
  const { settings, sessions } = store.state;
  if (!settings.enabled || settings.saveMode === "off") return false;
  const ledger = sessionId ? sessions[sessionId] : null;
  if (!ledger || ledger.memoryOff) return false;
  return ledger.protocolTurn > 0;
}

function sessionIdFromBody(body) {
  try {
    const parsed = JSON.parse(body);
    const id = parsed && parsed.chat_session_id;
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

function onSend(msg) {
  if (!usable()) return null;
  const kind = String(msg.kind || "");
  const id = String(msg.id || "");

  if (kind !== "completion" && kind !== "edit") {
    // regenerate / continue / resume: nothing to add, but watch the reply.
    if (isStreamKind(kind)) {
      const sessionId = sessionIdFromBody(msg.body) || currentSessionId();
      remember(id, { kind, sessionId, capture: captureAllowed(sessionId), assembler: createStreamAssembler() });
    }
    return null;
  }

  const sessionGuess = sessionIdFromBody(msg.body);
  const plan = planSend({
    kind,
    body: msg.body,
    state: {
      settings: store.state.settings,
      memories: store.state.memories,
      skills: store.state.skills,
      sessions: store.state.sessions,
      draft: live.draft,
      nonce: store.state.meta.nonce,
    },
    recentPrompts: sessionGuess ? recentPrompts.get(sessionGuess) || [] : [],
    now: Date.now(),
  });

  const report = plan.report || {};
  const sessionId = report.sessionId || sessionGuess;

  if (plan.ledger) {
    const isNew = !store.state.sessions[plan.ledger.id];
    store.putSession(plan.ledger).catch(() => {});
    if (isNew) {
      // The draft controls now belong to this conversation.
      live.draft = emptyDraft();
      emit("chat");
    }
  }

  if (report.reason === "unrecognised-format") {
    live.formatProblem = true;
    emit("health");
  } else if (report.action === "injected" && live.formatProblem) {
    live.formatProblem = false;
    emit("health");
  }

  if (report.action === "injected" && Array.isArray(report.memoryKeys) && report.memoryKeys.length) {
    noteUse(report.memoryKeys);
  }

  rememberPrompt(sessionId, msg.body);
  log({
    at: Date.now(),
    kind,
    sessionId,
    action: report.action || "none",
    reason: report.reason || "",
    full: Boolean(report.full),
    addedText: report.addedText || "",
    memoryKeys: report.memoryKeys || [],
    skillNames: report.skillNames || [],
    promptChars: report.promptChars || 0,
    addedChars: report.addedChars || 0,
    notes: report.notes || [],
  });

  remember(id, { kind, sessionId, capture: captureAllowed(sessionId), assembler: createStreamAssembler() });

  return typeof plan.body === "string" ? { body: plan.body } : null;
}

function rememberPrompt(sessionId, body) {
  if (!sessionId) return;
  try {
    const prompt = JSON.parse(body).prompt;
    if (typeof prompt !== "string" || !prompt.trim()) return;
    const list = recentPrompts.get(sessionId) || [];
    list.unshift(prompt.slice(0, 2000));
    recentPrompts.set(sessionId, list.slice(0, 2));
    if (recentPrompts.size > 50) recentPrompts.delete(recentPrompts.keys().next().value);
  } catch {
    // not JSON: nothing to remember
  }
}

function noteUse(keys) {
  const now = Date.now();
  store
    .update("memories", (memories) => {
      for (const key of keys) {
        const record = Object.prototype.hasOwnProperty.call(memories, key) ? memories[key] : null;
        if (!record) continue;
        record.lastUsedAt = now;
        record.useCount = (Number(record.useCount) || 0) + 1;
      }
      return memories;
    })
    .catch(() => {});
}

function log(entry) {
  live.activity.unshift(entry);
  if (live.activity.length > MAX_ACTIVITY) live.activity.length = MAX_ACTIVITY;
  emit("activity");
}

function onChunk(msg) {
  const request = requests.get(String(msg.id || ""));
  if (!request || typeof msg.text !== "string") return;
  request.assembler.feed(msg.text);
}

function onEnd(msg) {
  const id = String(msg.id || "");
  const request = requests.get(id);
  if (!request) return;
  requests.delete(id);

  const result = request.assembler.finish();
  const status = Number(msg.status) || 0;
  const httpOk = status === 0 || (status >= 200 && status < 300);

  if (httpOk) {
    const readable = Boolean(result && result.ok && typeof result.answer === "string" && result.answer.trim());
    const before = health().level;
    live.unreadable = readable ? 0 : live.unreadable + 1;
    if (health().level !== before) emit("health");
  }

  if (!request.capture || !usable() || !result || typeof result.answer !== "string") return;
  // Settings may have changed while the reply was streaming.
  if (!captureAllowed(request.sessionId)) return;
  offer(extractProposals(result.answer, store.state.meta.nonce), request.sessionId);
}

function onHistory(msg) {
  if (typeof msg.text !== "string") return null;
  let parsed;
  try {
    parsed = JSON.parse(msg.text);
  } catch {
    return null;
  }
  const result = stripFromJson(parsed, { legacy: true });
  if (!result.changed) return null;
  return { text: JSON.stringify(result.value) };
}

function onShare(msg) {
  if (!usable() || !store.state.settings.shareGuard) return null;
  const sessionId = sessionIdFromBody(msg.body) || currentSessionId();
  const ledger = sessionId ? store.state.sessions[sessionId] : null;
  if (!ledger || !ledger.injected) return null;
  return { confirm: SHARE_QUESTION };
}

// ── Proposals ─────────────────────────────────────────────────────────────

/**
 * Turn captured save items into proposals. Used by the stream capture and by
 * the page fallback; the two are de-duplicated by proposal id.
 * @param {Array<{ key: string, value: string, importance: string }>} items  already sanitised
 * @param {string | null} sessionId
 */
export function offer(items, sessionId) {
  if (!Array.isArray(items) || !items.length || !usable()) return;
  const { settings, memories, seen, pending, sessions } = store.state;
  if (!settings.enabled || settings.saveMode === "off") return;

  const ledger = sessionId ? sessions[sessionId] : null;
  const label = ledger && Array.isArray(ledger.labels) && ledger.labels.length === 1 ? ledger.labels[0] : "";
  const known = new Set([...seen, ...pending.map((p) => p.pid)]);
  const fresh = [];

  for (const item of items) {
    const pid = proposalId(item);
    if (known.has(pid)) continue;
    const verdict = classifyProposal(item, memories);
    if (verdict.kind === "same") continue;
    known.add(pid);
    fresh.push({
      pid,
      key: item.key,
      value: item.value,
      importance: item.importance,
      label,
      sessionId: sessionId || "",
      at: Date.now(),
      kind: verdict.kind,
      previousValue: verdict.previousValue,
      similarKey: verdict.similarKey,
    });
  }
  if (!fresh.length) return;

  if (settings.saveMode === "auto") {
    autoSave(fresh).catch(() => {});
    return;
  }
  store
    .update("pending", (list) => {
      const have = new Set(list.map((p) => p.pid));
      return [...list, ...fresh.filter((p) => !have.has(p.pid))];
    })
    .then(() => emit("proposal", fresh))
    .catch(() => {});
}

/**
 * Items read from the page (dom-guard). Same conditions as the stream capture.
 * @param {Array<{ key: string, value: string, importance: string }>} items
 */
export function offerFromPage(items) {
  const sessionId = currentSessionId();
  if (!captureAllowed(sessionId)) return;
  offer(items, sessionId);
}

function recordFrom(proposal, existing, now) {
  return {
    ...(existing || {}),
    value: proposal.value,
    importance: proposal.importance,
    label: existing ? existing.label : proposal.label || "",
    enabled: existing ? existing.enabled : true,
    pinned: existing ? existing.pinned : false,
    createdAt: existing ? existing.createdAt : now,
    updatedAt: now,
    lastUsedAt: existing ? existing.lastUsedAt : 0,
    useCount: existing ? existing.useCount : 0,
    source: existing ? existing.source : "model",
  };
}

async function autoSave(proposals) {
  const now = Date.now();
  const previous = {};
  await store.update("memories", (memories) => {
    for (const p of proposals) {
      const existing = Object.prototype.hasOwnProperty.call(memories, p.key) ? memories[p.key] : null;
      previous[p.key] = existing ? { ...existing } : null;
      memories[p.key] = recordFrom(p, existing, now);
    }
    return memories;
  });
  await store.markSeen(proposals.map((p) => p.pid));
  live.lastAutoSave = { at: now, previous, keys: proposals.map((p) => p.key) };
  emit("autosave", proposals);
}

/** Undo the last automatic save. */
export async function undoAutoSave() {
  const last = live.lastAutoSave;
  if (!last) return false;
  live.lastAutoSave = null;
  await store.update("memories", (memories) => {
    for (const key of last.keys) {
      const before = last.previous[key];
      if (before) memories[key] = before;
      else delete memories[key];
    }
    return memories;
  });
  return true;
}

/**
 * Save a pending proposal, optionally with edits made on the card.
 * @param {string} pid
 * @param {{ key?: string, value?: string, importance?: string, replaceKey?: string }} [edits]
 *   replaceKey: delete that existing memory as part of the save ("Replace that one").
 */
export async function acceptProposal(pid, edits = {}) {
  const proposal = store.state.pending.find((p) => p.pid === pid);
  if (!proposal) return false;
  const key = sanitizeKey(edits.key ?? proposal.key);
  const value = cleanValue(edits.value ?? proposal.value);
  if (!key || !value) return false;
  const final = {
    ...proposal,
    key,
    value,
    importance: normalizeImportance(edits.importance ?? proposal.importance),
  };
  const now = Date.now();
  await store.update("memories", (memories) => {
    if (edits.replaceKey && edits.replaceKey !== key && Object.prototype.hasOwnProperty.call(memories, edits.replaceKey)) {
      delete memories[edits.replaceKey];
    }
    const existing = Object.prototype.hasOwnProperty.call(memories, key) ? memories[key] : null;
    memories[key] = recordFrom(final, existing, now);
    return memories;
  });
  await store.update("pending", (list) => list.filter((p) => p.pid !== pid));
  await store.markSeen(pid);
  return true;
}

/** @param {string} pid */
export async function dismissProposal(pid) {
  await store.update("pending", (list) => list.filter((p) => p.pid !== pid));
  await store.markSeen(pid);
}

export async function dismissAllProposals() {
  const pids = store.state.pending.map((p) => p.pid);
  if (!pids.length) return;
  await store.update("pending", () => []);
  await store.markSeen(pids);
}

// ── Per-chat controls ─────────────────────────────────────────────────────

/** @returns {string | null} the conversation open in this tab */
export function currentSessionId() {
  try {
    return sessionIdFromPath(location.pathname);
  } catch {
    return null;
  }
}

/** Controls for the conversation open in this tab (or the draft for a new chat). */
export function chatControls() {
  const id = currentSessionId();
  const ledger = id ? store.state.sessions[id] : null;
  const source = ledger || live.draft;
  return {
    sessionId: id,
    started: Boolean(ledger),
    memoryOff: Boolean(source.memoryOff),
    labels: Array.isArray(source.labels) ? [...source.labels] : null,
    skillOverrides: { ...(source.skillOverrides || {}) },
    turns: ledger ? ledger.turns : 0,
    sentCount: ledger ? Object.keys(ledger.sent || {}).length : 0,
  };
}

/**
 * Change the controls of the conversation open in this tab.
 * @param {{ memoryOff?: boolean, labels?: string[] | null, skillOverrides?: Object<string, boolean> }} patch
 */
export function setChatControls(patch) {
  const id = currentSessionId();
  const existing = id ? store.state.sessions[id] : null;
  const apply = (target) => {
    if ("memoryOff" in patch) target.memoryOff = Boolean(patch.memoryOff);
    if ("labels" in patch) target.labels = Array.isArray(patch.labels) ? [...patch.labels] : null;
    if ("skillOverrides" in patch) target.skillOverrides = { ...(patch.skillOverrides || {}) };
    return target;
  };
  if (existing) {
    store.putSession(apply({ ...existing })).catch(() => {});
  } else if (id) {
    // An existing conversation we have never sent anything in.
    store.putSession(apply(newLedger(id, live.draft, Date.now()))).catch(() => {});
  } else {
    apply(live.draft);
  }
  emit("chat");
}

/** Send every memory again in this conversation on the next message. */
export function resendInThisChat() {
  const id = currentSessionId();
  const ledger = id ? store.state.sessions[id] : null;
  if (!ledger) return;
  store.putSession({ ...ledger, sent: {}, skills: {}, protocolTurn: 0, injected: false }).catch(() => {});
  emit("chat");
}

/** Called when the URL changes (the site is a single-page app). */
export function onNavigate() {
  emit("chat");
}
