import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cssForShadow } from "../src/content/ui/shadow-css.js";

test("cssForShadow: host and theme selectors", () => {
  assert.equal(cssForShadow("#dsm-root { all: initial; }"), ":host { all: initial; }");
  assert.equal(cssForShadow("#dsm-root button:disabled,\n#dsm-root *{x:1}"), ":host button:disabled,\n:host *{x:1}");
  assert.equal(cssForShadow("body.dark .dsm-modal{a:b}"), ":host-context(body.dark) .dsm-modal{a:b}");
  assert.equal(
    cssForShadow('body.dark .a,\nbody[data-ds-dark-theme="dark"] .a {x:1}'),
    ':host-context(body.dark) .a,\n:host-context(body[data-ds-dark-theme="dark"]) .a {x:1}',
  );
  assert.equal(cssForShadow("body:not(.dark) .a:hover{x:1}"), ":host-context(body:not(.dark)) .a:hover{x:1}");
  // Minified, and inside a media query.
  assert.equal(
    cssForShadow(".a{x:1}body.dark .b,html.dark .c{x:2}@media (max-width:9px){body.light .d{x:3}}"),
    ".a{x:1}:host-context(body.dark) .b,:host-context(html.dark) .c{x:2}@media (max-width:9px){:host-context(body.light) .d{x:3}}",
  );
});

test("cssForShadow leaves everything else alone", () => {
  for (const css of [
    ":root,\nbody.light,\nbody:not(.dark) {\n  --dsm-bg: #fff;\n}",
    "html.dark, body.dark { --dsm-bg: #000; }",
    ".dsm-body { color: red; }",
    ".dsm-html-preview .x { color: red; }",
    "#dsm-root-other { x: 1; }",
    "",
  ]) {
    assert.equal(cssForShadow(css), css);
  }
  assert.equal(cssForShadow(undefined), "");
});

test("cssForShadow on the real stylesheet: no page-only selector is left in front of a rule", () => {
  const out = cssForShadow(readFileSync(new URL("../src/styles/content.css", import.meta.url), "utf8"));
  assert.equal(/#dsm-root(?![\w-])/.test(out.replace(/\/\*[\s\S]*?\*\//g, "")), false);
  assert.equal(/^(?:html|body)[^\s,{]*[ \t]+[.#[\w:*]/m.test(out), false);
  assert.ok(out.includes(":host-context(body.dark) .dsm-modal"));
});
