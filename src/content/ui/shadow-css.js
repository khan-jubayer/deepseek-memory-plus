/**
 * Adapt the page stylesheet for use inside the UI's shadow root.
 *
 * The stylesheet is written for the page: it scopes rules with `#dsm-root`
 * and switches theme with `body.dark .x` style selectors. Inside a shadow
 * root neither matches, because the host and <body> are outside the tree.
 * So:
 *   #dsm-root            ->  :host
 *   body.dark .x         ->  :host-context(body.dark) .x
 *   html[data-x="y"] .x  ->  :host-context(html[data-x="y"]) .x
 *
 * Rules that only set custom properties on :root / body / html are left as
 * they are: they do not match in here, and do not need to, because custom
 * properties set by the page-level copy of the stylesheet are inherited
 * through the shadow boundary.
 *
 * No DOM. Works on the stylesheet as written and as minified.
 */

// A compound selector on html or body (classes, attributes, pseudo-classes),
// at the start of a selector, followed by a descendant combinator.
const CONTEXT_RE =
  /(^|[,{}]\s*)((?:html|body)(?:\[[^\]]*\]|[.#][\w-]+|:[\w-]+(?:\([^()]*\))?)*)[ \t]+(?=[.#[\w:*])/gm;

/**
 * @param {string} css
 * @returns {string}
 */
export function cssForShadow(css) {
  return String(css ?? "")
    .replace(CONTEXT_RE, "$1:host-context($2) ")
    .replace(/#dsm-root(?![\w-])/g, ":host");
}
