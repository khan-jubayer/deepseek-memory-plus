/**
 * MAIN-world entry. Loaded as a `world: "MAIN"` content script at
 * document_start, before any page script. All behaviour is in shim.js.
 */
import { installShim } from "./shim.js";

try {
  installShim(window);
} catch {
  // Fail open: the page keeps its native XMLHttpRequest and fetch.
}
