/**
 * Page fallback (docs/DESIGN.md 6.2 and 7).
 *
 * The primary paths work on the wire: saves are read from the reply stream
 * and history is cleaned before the site sees it. This file covers what the
 * wire cannot:
 *
 *  1. The save block the model writes at the end of a reply is rendered by
 *     the site as a code block. It is hidden by marking that one element.
 *     If the stream capture missed it, its content is offered from here.
 *  2. Conversations the site shows from its own cache can still contain a
 *     context block in the user's bubble. It is removed from the text nodes.
 *
 * Nothing here uses innerHTML, and nothing is touched unless it carries one
 * of our own markers.
 */

import { CONTEXT_TAG, SAVE_LABEL } from "../core/blocks.js";
import { extractProposals } from "../core/proposals.js";

const HIDDEN = "data-dsm-hidden";
const CODE_BLOCK = ".md-code-block";
const MESSAGE = ".ds-message";
const OPEN_RE = new RegExp(`\\s*<${CONTEXT_TAG} id="[a-z0-9]{8,32}">`);
const CLOSE = `</${CONTEXT_TAG}>`;
const WHOLE_RE = new RegExp(`\\s*<${CONTEXT_TAG} id="[a-z0-9]{8,32}">[\\s\\S]*?</${CONTEXT_TAG}>`, "g");

let observer = null;
let getNonce = () => "";
let onItems = () => {};

/**
 * @param {{ nonce: () => string, onItems: (items: Array<{ key: string, value: string, importance: string }>) => void }} options
 */
export function startDomGuard(options) {
  if (observer) return;
  getNonce = options.nonce;
  onItems = options.onItems;

  observer = new MutationObserver(onMutations);
  observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  scan(document.documentElement);
}

export function stopDomGuard() {
  if (observer) observer.disconnect();
  observer = null;
}

function onMutations(mutations) {
  for (const mutation of mutations) {
    try {
      if (mutation.type === "characterData") {
        checkTextNode(mutation.target);
        continue;
      }
      for (const node of mutation.addedNodes) {
        if (node.nodeType === 3) checkTextNode(node);
        else if (node.nodeType === 1) scan(node);
      }
    } catch {
      // The page keeps working whatever happens here.
    }
  }
}

function scan(root) {
  if (!root || root.nodeType !== 1) return;
  if (root.id === "dsm-root" || (root.closest && root.closest("#dsm-root"))) return;

  if (root.matches && root.matches(CODE_BLOCK)) checkCodeBlock(root);
  else if (root.closest) {
    const outer = root.closest(CODE_BLOCK);
    if (outer) checkCodeBlock(outer);
  }
  if (root.querySelectorAll) {
    for (const block of root.querySelectorAll(CODE_BLOCK)) checkCodeBlock(block);
  }

  const text = root.textContent || "";
  if (text.includes(`<${CONTEXT_TAG}`)) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let node;
    while ((node = walker.nextNode())) {
      if (node.data.includes(`<${CONTEXT_TAG}`)) nodes.push(node);
    }
    for (const textNode of nodes) cleanContext(textNode);
  }
}

function checkTextNode(node) {
  if (!node || node.nodeType !== 3) return;
  const parent = node.parentElement;
  if (!parent || parent.closest("#dsm-root")) return;
  const block = parent.closest(CODE_BLOCK);
  if (block) checkCodeBlock(block);
  if (node.data.includes(`<${CONTEXT_TAG}`)) cleanContext(node);
}

// ── 1. Save blocks ────────────────────────────────────────────────────────

/**
 * The first few non-blank characters of an element's text, read without
 * building the whole string. This runs on every change inside every code
 * block while a reply streams, so it must not cost more as the block grows.
 */
function codeStart(element, wanted = 12) {
  if (!element) return "";
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let out = "";
  let node;
  while (out.length < wanted && (node = walker.nextNode())) {
    out += out ? node.data : node.data.trimStart();
  }
  return out;
}

function checkCodeBlock(block) {
  const pre = block.querySelector("pre");

  if (!block.hasAttribute(HIDDEN)) {
    const head = codeStart(pre);
    let ours = /^\{\s*"dsm"/.test(head);
    if (!ours && (head === "" || head.startsWith("{"))) {
      const banner = block.querySelector(".md-code-block-banner-wrap, .md-code-block-banner");
      ours = Boolean(banner) && (banner.textContent || "").includes(SAVE_LABEL);
    }
    if (!ours) return;
    block.setAttribute(HIDDEN, "");
  }

  // Ours: the block is short, so reading all of it is cheap.
  const code = pre ? pre.textContent || "" : "";
  const start = code.trimStart();
  if (!start || block.dataset.dsmRead === code) return;
  const nonce = getNonce();
  if (!nonce) return;
  // Reuse the strict parser: only a complete payload with this install's nonce yields items.
  const items = extractProposals("```" + SAVE_LABEL + "\n" + code.trim() + "\n```", nonce);
  if (!items.length) return;
  block.dataset.dsmRead = code;
  onItems(items);
}

// ── 2. Context blocks shown from the site's cache ─────────────────────────

function cleanContext(textNode) {
  const parent = textNode.parentElement;
  if (!parent || !parent.closest(MESSAGE)) return;
  // Never touch something the user is typing in.
  if (parent.closest("textarea, input, [contenteditable='true']")) return;

  const data = textNode.data;

  // Whole block inside one text node.
  if (data.includes(CLOSE)) {
    const cleaned = data.replace(WHOLE_RE, "");
    if (cleaned !== data) {
      textNode.data = cleaned;
      return;
    }
  }

  // Block spread over sibling text nodes (line breaks rendered as <br>).
  const open = OPEN_RE.exec(data);
  if (!open) return;
  const between = [];
  let closing = null;
  for (let node = textNode.nextSibling; node; node = node.nextSibling) {
    if (node.nodeType === 3 && node.data.includes(CLOSE)) {
      closing = node;
      break;
    }
    between.push(node);
  }
  if (!closing) return;

  textNode.data = data.slice(0, open.index);
  for (const node of between) {
    if (node.nodeType === 3) node.data = "";
    else if (node.nodeType === 1 && node.tagName === "BR") node.setAttribute(HIDDEN, "");
    // Any other element between the tags is left alone.
  }
  closing.data = closing.data.slice(closing.data.indexOf(CLOSE) + CLOSE.length);
}
