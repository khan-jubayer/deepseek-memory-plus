/**
 * Content script entry point (isolated world, document_start).
 *
 * Order matters: the handshake with the page shim starts first, before any
 * page script can run, then state is loaded, then the UI is mounted once the
 * page has a body.
 */

import "dsm-platform-globals";
import "../styles/content.css";

import * as store from "./store.js";
import * as engine from "./engine.js";
import { startDomGuard } from "./dom-guard.js";
import { mountUi } from "./ui/mount.js";
import { initSettingsIntegration } from "./ui/SettingsIntegration.js";
import { i18n } from "../lib/i18n.svelte.js";

const BOOTSTRAP = Symbol.for("__dsmInit");

if (!window[BOOTSTRAP]) {
  Object.defineProperty(window, BOOTSTRAP, { value: true, writable: false });
  engine.connect();
  init().catch(() => {});
}

async function init() {
  await store.init();
  i18n.init(store.state.settings.syncLocale ? null : store.state.settings.locale);

  startDomGuard({
    nonce: () => store.state.meta.nonce,
    onItems: (items) => engine.offerFromPage(items),
  });

  await waitForBody();
  mountUi();
  initSettingsIntegration();
  watchNavigation();

  // Extension icon click (sent by the background worker).
  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === "DSM_OPEN_DRAWER") window.dispatchEvent(new CustomEvent("dsm:open"));
    });
  } catch {
    // No runtime messaging available: the menu entry and the pill still open the panel.
  }

  // Alt+M opens the panel.
  window.addEventListener("keydown", (e) => {
    // e.code as well: on some layouts Alt changes the character that e.key reports.
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.code === "KeyM" || e.key === "m" || e.key === "M")) {
      e.preventDefault();
      window.dispatchEvent(new CustomEvent("dsm:open"));
    }
  });
}

/** The site is a single-page app: tell the engine when the conversation changes. */
function watchNavigation() {
  let last = location.pathname;
  const check = () => {
    if (location.pathname === last) return;
    last = location.pathname;
    engine.onNavigate();
  };
  window.addEventListener("popstate", check);
  setInterval(check, 500);
}

function waitForBody() {
  if (document.body) return Promise.resolve();
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      if (document.body) {
        observer.disconnect();
        resolve();
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  });
}
