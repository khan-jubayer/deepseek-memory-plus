/**
 * Mount the Svelte UI into the page.
 *
 * The UI shows memories, skills and the activity log (which includes the
 * install nonce), so it must not be readable by the page's own scripts
 * (docs/DESIGN.md, invariant 3). It is therefore mounted inside a closed
 * shadow root: the page sees one empty <div id="dsm-root"> and cannot reach
 * what is inside it. The page still receives keyboard and pointer events that
 * happen there, as it does for anything on the page.
 *
 * The UI reads the store and the engine by itself (see ui-state.svelte.js),
 * so nothing is returned: the engine needs no handle on the UI.
 */

import { mount } from "svelte";
import App from "./App.svelte";
import styles from "../../styles/content.css?inline";
import { cssForShadow } from "./shadow-css.js";

const ROOT_ID = "dsm-root";

/** Mount the app once. Calling it again does nothing. */
export function mountUi() {
  if (!document.body || document.getElementById(ROOT_ID)) return;

  const host = document.createElement("div");
  host.id = ROOT_ID;

  try {
    const shadow = host.attachShadow({ mode: "closed" });
    addStyles(shadow, cssForShadow(styles));
    const target = document.createElement("div");
    target.className = "dsm-shadow-target";
    shadow.appendChild(target);
    document.body.appendChild(host);
    mount(App, { target });
  } catch {
    // The site must keep working without our UI.
    host.remove();
  }
}

function addStyles(shadow, css) {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    shadow.adoptedStyleSheets = [sheet];
  } catch {
    const style = document.createElement("style");
    style.textContent = css;
    shadow.appendChild(style);
  }
}
