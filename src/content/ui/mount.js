/**
 * Mount the Svelte UI into the page.
 *
 * The UI reads the store and the engine by itself (see ui-state.svelte.js),
 * so nothing is returned: the engine needs no handle on the UI.
 */

import { mount } from "svelte";
import App from "./App.svelte";

const ROOT_ID = "dsm-root";

/** Mount the app once. Calling it again does nothing. */
export function mountUi() {
  if (!document.body || document.getElementById(ROOT_ID)) return;

  const root = document.createElement("div");
  root.id = ROOT_ID;
  document.body.appendChild(root);

  try {
    mount(App, { target: root });
  } catch {
    // The site must keep working without our UI.
    root.remove();
  }
}
