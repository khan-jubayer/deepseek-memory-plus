/**
 * Reactive mirror of the store and the engine for the Svelte components.
 *
 * `store.state` is a plain object, so the parts the UI shows are copied into
 * `$state.raw` fields here and refreshed from `store.subscribe` and
 * `engine.subscribe`. Components read `ui.*` and write through
 * `store.update(...)` and the engine functions; they never write to `ui.*`
 * data fields directly.
 */

import * as store from "../store.js";
import * as engine from "../engine.js";
import { i18n, t } from "../../lib/i18n.svelte.js";

const TOAST_MS = 3200;
const TOAST_ACTION_MS = 9000;

class UiState {
  settings = $state.raw({ ...store.state.settings });
  memories = $state.raw({});
  skills = $state.raw([]);
  pending = $state.raw([]);
  activity = $state.raw([]);
  health = $state.raw({ level: "green", message: "" });
  chat = $state.raw(engine.chatControls());
  /** @type {Array<{ id: number, message: string, actionLabel?: string, action?: () => void }>} */
  toasts = $state.raw([]);
  /** Clock tick, so relative times stay fresh while the panel is open. */
  now = $state(Date.now());
}

export const ui = new UiState();

let toastSeq = 0;

/**
 * Show a short message. With `action`, the toast stays longer and shows a button.
 * @param {string} message
 * @param {{ actionLabel?: string, action?: () => void }} [options]
 */
export function toast(message, options = {}) {
  const id = ++toastSeq;
  ui.toasts = [...ui.toasts, { id, message: String(message), actionLabel: options.actionLabel, action: options.action }];
  setTimeout(() => dismissToast(id), options.action ? TOAST_ACTION_MS : TOAST_MS);
  return id;
}

export function dismissToast(id) {
  ui.toasts = ui.toasts.filter((item) => item.id !== id);
}

/** Health with a translated message. */
function readHealth() {
  const raw = engine.health();
  let message = raw.message;
  if (raw.level === "green") message = t("v2.health.working");
  else if (raw.level === "amber") message = t("v2.health.format");
  else if (!store.isAlive()) message = t("v2.health.updated");
  else message = t("v2.health.notConnected");
  return { level: raw.level, message };
}

function refreshHealth() {
  const next = readHealth();
  if (next.level !== ui.health.level || next.message !== ui.health.message) ui.health = next;
}

function refreshChat() {
  ui.chat = engine.chatControls();
}

function applyLocale() {
  const { syncLocale, locale } = store.state.settings;
  if (syncLocale) i18n.init(null);
  else i18n.setLocale(locale);
}

function refreshPart(part) {
  switch (part) {
    case "settings":
      ui.settings = { ...store.state.settings };
      applyLocale();
      refreshHealth();
      break;
    case "memories":
      ui.memories = { ...store.state.memories };
      refreshChat();
      break;
    case "skills":
      ui.skills = [...store.state.skills];
      refreshChat();
      break;
    case "pending":
      ui.pending = [...store.state.pending];
      break;
    case "sessions":
      refreshChat();
      break;
    case "ready":
      refreshAll();
      break;
    default:
      break;
  }
}

function refreshAll() {
  ui.settings = { ...store.state.settings };
  ui.memories = { ...store.state.memories };
  ui.skills = [...store.state.skills];
  ui.pending = [...store.state.pending];
  ui.activity = [...engine.live.activity];
  refreshChat();
  refreshHealth();
}

function onEngine(what, detail) {
  switch (what) {
    case "activity":
      ui.activity = [...engine.live.activity];
      break;
    case "health":
      refreshHealth();
      break;
    case "chat":
      refreshChat();
      break;
    case "autosave": {
      const keys = Array.isArray(detail) ? detail.map((p) => p.key).filter(Boolean) : [];
      if (!keys.length) break;
      toast(t("v2.cards.autoSaved", { keys: keys.join(", ") }), {
        actionLabel: t("v2.common.undo"),
        action: () => {
          engine
            .undoAutoSave()
            .then((done) => {
              if (done) toast(t("v2.cards.undone"));
            })
            .catch(() => {});
        },
      });
      break;
    }
    default:
      break;
  }
}

/**
 * Start following the store and the engine.
 * @returns {() => void} stop
 */
export function startSync() {
  refreshAll();
  const offStore = store.subscribe(refreshPart);
  const offEngine = engine.subscribe(onEngine);
  // The extension context can become invalid without any event; the clock
  // tick also keeps "5 minutes ago" texts current.
  const timer = setInterval(() => {
    ui.now = Date.now();
    refreshHealth();
  }, 15000);
  return () => {
    offStore();
    offEngine();
    clearInterval(timer);
  };
}

/** Change settings through the store. */
export function saveSettings(patch) {
  return store.update("settings", (current) => ({ ...current, ...patch })).catch(() => {
    toast(t("v2.common.saveFailed"));
  });
}

/** Ask the app to open the panel, optionally on a given tab. */
export function openPanel(tab) {
  window.dispatchEvent(new CustomEvent("dsm:open", { detail: tab ? { tab } : null }));
}

/**
 * "5 minutes ago" style text.
 * @param {number} at
 * @param {number} [now]
 */
export function ago(at, now = Date.now()) {
  const ms = Math.max(0, now - Number(at || 0));
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return t("v2.time.now");
  if (minutes < 60) return t("v2.time.minutes", { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("v2.time.hours", { n: hours });
  const days = Math.floor(hours / 24);
  if (days < 30) return t("v2.time.days", { n: days });
  try {
    return new Date(at).toLocaleDateString();
  } catch {
    return "";
  }
}

/** Distinct labels in use on memories, sorted. */
export function labelsOf(memories) {
  const set = new Set();
  for (const record of Object.values(memories || {})) {
    if (record && record.label) set.add(record.label);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

export function isCore(record) {
  return Boolean(record) && (record.importance === "always" || Boolean(record.pinned));
}
