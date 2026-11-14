/**
 * Decides what, if anything, is appended to an outgoing message.
 * See docs/DESIGN.md sections 4.2 (budgets), 5.1, 5.2 and 5.3.
 *
 * `planSend` is pure: it never changes `state`, and it never throws. The
 * user's own text is kept byte for byte; the only thing ever removed from a
 * prompt is a complete context block carrying this install's nonce.
 *
 * No DOM, no chrome.*, imports only from src/core.
 */

import { isValidNonce } from "./ids.js";
import {
  neutralize,
  wrapContext,
  appendContext,
  stripContextBlocks,
  buildSaveProtocol,
  buildReminder,
  HEADER_FULL,
  HEADER_MORE,
} from "./blocks.js";
import { selectMemories } from "./relevance.js";
import { normalizeSettings, normalizeLedger, skillHash } from "./model.js";

/** @typedef {import("./model.js").Ledger} Ledger */
/** @typedef {import("./relevance.js").Memory} Memory */

/**
 * Characters of contextual memory text per message: `first` on a full send,
 * `later` on a follow-up.
 */
export const BUDGETS = Object.freeze({
  small: Object.freeze({ first: 600, later: 300 }),
  medium: Object.freeze({ first: 1500, later: 750 }),
  large: Object.freeze({ first: 4000, later: 2000 }),
  all: Object.freeze({ first: Infinity, later: Infinity }),
});

export const CORE_CAP_CHARS = 3000;
export const MAX_BLOCK_CHARS = 24000;

const MAX_CONTEXT_MEMORIES = 12;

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

function oneLine(text) {
  return String(text ?? "").replace(/\s*[\r\n]+\s*/g, " ");
}

function memoryLine(memory) {
  return `- ${neutralize(oneLine(memory.key))}: ${neutralize(oneLine(memory.value))}`;
}

function skillTitle(skill) {
  return neutralize(oneLine(skill.name).trim()) || "Skill";
}

/**
 * An integer too large to survive JSON.parse exactly would be changed by
 * re-serialising the body, so such a body is left alone.
 */
function hasUnsafeNumber(value, depth = 0) {
  if (typeof value === "number") return Number.isInteger(value) && !Number.isSafeInteger(value);
  if (depth > 24 || value === null || typeof value !== "object") return false;
  for (const item of Array.isArray(value) ? value : Object.values(value)) {
    if (hasUnsafeNumber(item, depth + 1)) return true;
  }
  return false;
}

/**
 * A fresh ledger for a conversation, taking the per-chat switches from the
 * draft (the choices made before the conversation had an id).
 * @param {string} id
 * @param {{ memoryOff?: boolean, labels?: string[] | null, skillOverrides?: { [id: string]: boolean } } | null | undefined} draft
 * @param {number} now
 * @returns {Ledger}
 */
export function newLedger(id, draft, now) {
  const src = isObject(draft) ? draft : {};
  const stamp = typeof now === "number" && Number.isFinite(now) ? now : 0;
  /** @type {{ [id: string]: boolean }} */
  const skillOverrides = {};
  if (has(src, "skillOverrides") && isObject(src.skillOverrides)) {
    for (const [key, value] of Object.entries(src.skillOverrides)) {
      if (typeof value === "boolean") setOwn(skillOverrides, key, value);
    }
  }
  const labels =
    has(src, "labels") && Array.isArray(src.labels) ? src.labels.filter((label) => typeof label === "string") : null;
  return {
    id: String(id ?? ""),
    firstAt: stamp,
    lastAt: stamp,
    turns: 0,
    protocolTurn: 0,
    sent: {},
    skills: {},
    injected: false,
    memoryOff: has(src, "memoryOff") && src.memoryOff === true,
    labels,
    skillOverrides,
  };
}

function makeReport(kind) {
  return {
    kind: typeof kind === "string" ? kind : "",
    sessionId: null,
    action: "skipped",
    reason: "not-a-prompt-request",
    full: false,
    addedText: "",
    memoryKeys: [],
    skillNames: [],
    promptChars: 0,
    addedChars: 0,
    notes: [],
  };
}

/** Enabled memories that pass the chat's label filter, as Memory objects. */
function candidateMemories(memories, labels) {
  /** @type {Memory[]} */
  const out = [];
  if (!isObject(memories)) return out;
  for (const [key, record] of Object.entries(memories)) {
    if (!isObject(record)) continue;
    if (typeof record.value !== "string" || record.value.trim() === "") continue;
    if (record.enabled === false) continue;
    const label = typeof record.label === "string" ? record.label : "";
    if (label !== "" && labels !== null && !labels.includes(label)) continue;
    const updatedAt = typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) ? record.updatedAt : 0;
    out.push({ ...record, key, label, updatedAt });
  }
  return out;
}

/** Skills that are on for this chat, with their hashes. */
function activeSkills(skills, overrides) {
  const out = [];
  if (!Array.isArray(skills)) return out;
  const seen = new Set();
  for (const skill of skills) {
    if (!isObject(skill)) continue;
    if (typeof skill.id !== "string" || skill.id === "" || seen.has(skill.id)) continue;
    if (typeof skill.content !== "string" || skill.content.trim() === "") continue;
    seen.add(skill.id);
    const on = has(overrides, skill.id) ? overrides[skill.id] === true : skill.active !== false;
    if (!on) continue;
    const name = typeof skill.name === "string" ? skill.name : "Skill";
    out.push({ id: skill.id, name, content: skill.content, hash: skillHash({ name, content: skill.content }) });
  }
  return out;
}

function buildBlock({ full, core, context, skills, withdrawn, protocol, nonce }) {
  const sections = [];
  const lines = [...core, ...context].map(memoryLine);
  if (lines.length) sections.push(["## About the user", ...lines].join("\n"));
  if (skills.length) {
    const head = full
      ? "## Instructions from the user (skills)\nFollow these throughout this conversation."
      : "## Updated instructions (skills)\nThese replace earlier versions with the same name.";
    const parts = skills.map((skill) => `### ${skillTitle(skill)}\n${neutralize(skill.content.trim())}`);
    sections.push([head, ...parts].join("\n\n"));
  }
  if (withdrawn.length) {
    sections.push(`## Withdrawn instructions\nStop following these skills: ${withdrawn.map(skillTitle).join(", ")}.`);
  }
  if (protocol) sections.push(protocol);
  if (sections.length === 0) return "";
  return wrapContext([full ? HEADER_FULL : HEADER_MORE, ...sections].join("\n\n"), nonce);
}

function plan({ kind, body, state, recentPrompts = [], now }) {
  const report = makeReport(kind);
  const skip = (reason, extra = {}) => ({
    body: null,
    ledger: null,
    ...extra,
    report: { ...report, action: "skipped", reason },
  });

  if (kind !== "completion" && kind !== "edit") return skip("not-a-prompt-request");

  if (typeof body !== "string") return skip("unrecognised-format");
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return skip("unrecognised-format");
  }
  if (!isObject(parsed) || !has(parsed, "prompt") || typeof parsed.prompt !== "string") {
    return skip("unrecognised-format");
  }
  const rawSession = has(parsed, "chat_session_id") ? parsed.chat_session_id : null;
  const sessionId = typeof rawSession === "string" && rawSession !== "" ? rawSession : null;
  report.sessionId = sessionId;
  if (hasUnsafeNumber(parsed)) {
    report.notes.push("unsafe-number");
    return skip("unrecognised-format");
  }

  if (!isObject(state) || !isValidNonce(state.nonce)) {
    report.notes.push("invalid-state");
    return skip("memory-off");
  }
  const nonce = state.nonce;
  const settings = normalizeSettings(state.settings);
  const time = typeof now === "number" && Number.isFinite(now) ? now : Date.now();

  let previous = null;
  if (sessionId && isObject(state.sessions) && has(state.sessions, sessionId) && isObject(state.sessions[sessionId])) {
    previous = normalizeLedger({ ...state.sessions[sessionId], id: sessionId });
  }
  const base = previous ?? newLedger(sessionId ?? "", state.draft, time);
  if (!sessionId) report.notes.push("no-session-id");
  const turns = base.turns + 1;
  /** The ledger to store. Without a session id there is nowhere to keep one. */
  const ledgerWith = (changes) => (sessionId ? { ...base, turns, lastAt: time, ...changes } : null);

  const stripped = stripContextBlocks(parsed.prompt, nonce);
  const prompt = stripped.text;
  report.promptChars = prompt.length;
  const strippedBody = stripped.removed > 0 ? JSON.stringify({ ...parsed, prompt }) : null;
  const skipKeepingTurn = (reason, newBody) => {
    if (newBody) report.notes.push("stripped-own-block");
    return skip(reason, { body: newBody, ledger: ledgerWith({}) });
  };

  if (!settings.enabled) return skipKeepingTurn("memory-off", null);
  if (base.memoryOff) return skipKeepingTurn("chat-off", strippedBody);
  if (prompt.trim() === "") return skipKeepingTurn("empty-prompt", null);
  if (settings.skipWhenSearch && has(parsed, "search_enabled") && parsed.search_enabled === true) {
    return skipKeepingTurn("search-on", strippedBody);
  }

  const parent = has(parsed, "parent_message_id") ? parsed.parent_message_id : null;
  const full =
    kind === "edit" ||
    parent === null ||
    parent === undefined ||
    previous === null ||
    (base.protocolTurn === 0 && !base.injected);
  report.full = full;

  // Memories.
  const budget = BUDGETS[settings.budget] ?? BUDGETS.medium;
  const picked = selectMemories({
    memories: candidateMemories(state.memories, base.labels),
    prompt,
    recentPrompts: Array.isArray(recentPrompts) ? recentPrompts.filter((p) => typeof p === "string").slice(-2) : [],
    sent: full ? {} : base.sent,
    full,
    budget: {
      coreChars: CORE_CAP_CHARS,
      contextChars: full ? budget.first : budget.later,
      maxContext: MAX_CONTEXT_MEMORIES,
    },
    now: time,
  });
  const core = picked.core;
  const context = picked.context.map((entry) => entry.memory);
  for (const key of picked.dropped.core) report.notes.push(`core-dropped:${key}`);
  for (const key of picked.dropped.context) report.notes.push(`context-dropped:${key}`);

  // Skills.
  const active = activeSkills(state.skills, base.skillOverrides);
  const activeIds = new Set(active.map((skill) => skill.id));
  let skills = full
    ? active.slice()
    : active.filter((skill) => !(has(base.skills, skill.id) && base.skills[skill.id] === skill.hash));
  /** @type {Array<{ id: string, name: string }>} */
  const withdrawn = [];
  /** @type {string[]} */
  const forgotten = [];
  if (!full) {
    const all = Array.isArray(state.skills) ? state.skills.filter(isObject) : [];
    for (const id of Object.keys(base.skills)) {
      if (activeIds.has(id)) continue;
      const known = all.find((skill) => skill.id === id);
      if (known && typeof known.name === "string" && known.name.trim() !== "") {
        withdrawn.push({ id, name: known.name });
      } else {
        // Deleted skill: its name is no longer known, so it cannot be named.
        forgotten.push(id);
        report.notes.push("skill-removed-unnamed");
      }
    }
  }

  // Save protocol or reminder.
  let protocol = "";
  if (settings.saveMode !== "off") {
    if (full || base.protocolTurn === 0) protocol = buildSaveProtocol(nonce);
    else if (turns - base.protocolTurn >= settings.reminderEvery) protocol = buildReminder(nonce);
  }

  // Build, then fit into the block cap: skills go first (largest first), then
  // the least relevant contextual memories.
  const build = () => buildBlock({ full, core, context, skills, withdrawn, protocol, nonce });
  let block = build();
  while (block.length > MAX_BLOCK_CHARS && skills.length > 0) {
    let largest = 0;
    for (let i = 1; i < skills.length; i += 1) {
      if (skills[i].content.length > skills[largest].content.length) largest = i;
    }
    report.notes.push(`skill-dropped:${oneLine(skills[largest].name)}`);
    skills = skills.filter((_, i) => i !== largest);
    block = build();
  }
  while (block.length > MAX_BLOCK_CHARS && context.length > 0) {
    report.notes.push(`context-dropped:${context.pop().key}`);
    block = build();
  }
  if (block.length > MAX_BLOCK_CHARS) {
    report.notes.push("block-too-large");
    block = "";
  }

  if (block === "") {
    if (strippedBody) report.notes.push("stripped-own-block");
    const changes = forgotten.length ? { skills: without(base.skills, forgotten) } : {};
    return {
      body: strippedBody,
      ledger: ledgerWith(changes),
      report: { ...report, action: "none", reason: "nothing-new" },
    };
  }

  // Record what was sent.
  /** @type {{ [key: string]: number }} */
  const sent = full ? {} : { ...base.sent };
  for (const memory of [...core, ...context]) setOwn(sent, memory.key, memory.updatedAt);
  /** @type {{ [id: string]: string }} */
  const sentSkills = full ? {} : without(base.skills, [...forgotten, ...withdrawn.map((skill) => skill.id)]);
  for (const skill of skills) setOwn(sentSkills, skill.id, skill.hash);

  if (stripped.removed > 0) report.notes.push("stripped-own-block");
  return {
    body: JSON.stringify({ ...parsed, prompt: appendContext(prompt, block) }),
    ledger: ledgerWith({
      sent,
      skills: sentSkills,
      injected: true,
      protocolTurn: protocol ? turns : base.protocolTurn,
    }),
    report: {
      ...report,
      action: "injected",
      reason: "ok",
      addedText: block,
      addedChars: block.length + 2,
      memoryKeys: [...core, ...context].map((memory) => memory.key),
      skillNames: skills.map((skill) => skill.name),
    },
  };
}

function without(map, keys) {
  const out = {};
  for (const [key, value] of Object.entries(map)) {
    if (!keys.includes(key)) setOwn(out, key, value);
  }
  return out;
}

/**
 * Plan one outgoing request.
 *
 * `report.action` is "injected" when a block was added (reason "ok"), "none"
 * when everything was in order but there was nothing new to add (reason
 * "nothing-new"), and "skipped" when the request was deliberately left alone
 * (every other reason). `body` is the new request body, or null to send the
 * original unchanged. `ledger` is the record to store for the conversation,
 * or null when there is nothing to store.
 *
 * @param {Object} args
 * @param {string} args.kind  request kind from site.js
 * @param {unknown} args.body  raw request body
 * @param {{ settings: any, memories: { [key: string]: any }, skills: any[], sessions: { [id: string]: Ledger }, draft: { memoryOff?: boolean, labels?: string[] | null, skillOverrides?: { [id: string]: boolean } }, nonce: string }} args.state
 * @param {string[]} [args.recentPrompts]  earlier prompts of this conversation, oldest first
 * @param {number} args.now
 * @returns {{ body: string | null, ledger: Ledger | null, report: { kind: string, sessionId: string | null, action: "injected" | "none" | "skipped", reason: string, full: boolean, addedText: string, memoryKeys: string[], skillNames: string[], promptChars: number, addedChars: number, notes: string[] } }}
 */
export function planSend(args) {
  try {
    return plan(isObject(args) ? args : {});
  } catch {
    const report = makeReport(isObject(args) ? args.kind : "");
    report.reason = "unrecognised-format";
    report.notes.push("internal-error");
    return { body: null, ledger: null, report };
  }
}
