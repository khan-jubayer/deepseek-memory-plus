/**
 * The page fallback: which rendered code blocks are hidden as save blocks, and
 * what is read from them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

test("dom-guard hides save blocks only, and reads a complete one", async () => {
  const dom = new JSDOM("<!doctype html><body></body>");
  for (const k of ["document", "MutationObserver", "NodeFilter"]) globalThis[k] = dom.window[k];
  const { startDomGuard } = await import("../src/content/dom-guard.js");
  const got = [];
  startDomGuard({ nonce: () => "abcdefgh1234", onItems: (i) => got.push(...i) });
  const block = (label, code) => { const d = document.createElement("div"); d.className = "md-code-block";
    d.innerHTML = `<div class="md-code-block-banner-wrap"><div class="md-code-block-banner"><span>${label}</span></div></div><pre></pre>`;
    for (const part of code) { const s = document.createElement("span"); s.textContent = part; d.querySelector("pre").append(s); }
    document.body.append(d); return d; };
  const tick = () => new Promise((r) => setTimeout(r, 10));
  const js = block("javascript", ["  ", "{ \"a\": 1 }", "\nmore"]);
  const ours = block("dsm-save", ["\n", '{"dsm":"abcdefgh1234",', '"save":[{"key":"k","value":"v","importance":"called"}]}']);
  const bare = block("json", ['{ "dsm"', ': "zzzzzzzz9999" }']);
  const empty = block("dsm-save", []);
  const py = block("dsm-save-notes", ["print(1)"]);
  await tick();
  assert.equal(js.hasAttribute("data-dsm-hidden"), false);
  assert.equal(ours.hasAttribute("data-dsm-hidden"), true);
  assert.equal(bare.hasAttribute("data-dsm-hidden"), true);
  assert.equal(empty.hasAttribute("data-dsm-hidden"), true);
  assert.equal(py.hasAttribute("data-dsm-hidden"), false);
  assert.deepEqual(got, [{ key: "k", value: "v", importance: "called" }]);
});
