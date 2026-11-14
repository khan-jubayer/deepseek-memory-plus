/**
 * Choosing which memories go with a message: tokenising, scoring against the
 * prompt, and fitting the result into a size budget. See docs/DESIGN.md
 * section 5.3.
 *
 * No DOM, no chrome.*, no imports.
 */

/**
 * @typedef {Object} Memory
 * @property {string} key
 * @property {string} value
 * @property {"always" | "called"} importance
 * @property {string} [label]
 * @property {boolean} [enabled]
 * @property {boolean} [pinned]
 * @property {number} [createdAt]
 * @property {number} [updatedAt]
 * @property {number} [lastUsedAt]
 * @property {number} [useCount]
 * @property {string} [source]
 */

const STOP_WORDS = new Set(
  (
    "a an and are as at be been but by can could did do does for from had has have he her here him his " +
    "how i if in into is it its just me my no not of on or our she so some than that the their them then " +
    "there these they this those to too us was we were what when where which who why will with would you your " +
    "about also am any all please tell know want need like get make much many more most very"
  ).split(" "),
);

// Scripts written without spaces between words. U+30FC is the katakana
// prolonged sound mark, which belongs to the Common script.
const UNSPACED = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}\\u30fc";
// Either a run of an unspaced script, or a run of any other letters, digits
// and combining marks (marks matter for Indic scripts such as Bengali).
const RUN_RE = new RegExp(`([${UNSPACED}]+)|((?:(?![${UNSPACED}])[\\p{L}\\p{N}\\p{M}])+)`, "gu");
const HIRAGANA_ONLY_RE = /^[\p{Script=Hiragana}ー]+$/u;
const LATIN_LONG_RE = /^\p{Script=Latin}{5,}$/u;

const PREFIX_LEN = 5;
const PREFIX_WEIGHT = 0.7;
const KEY_WEIGHT = 1.5;
const RECENT_WEIGHT = 0.5;
const FRESH_MS = 14 * 24 * 60 * 60 * 1000;
const FRESH_BOOST = 1.1;
const MAX_TOKEN_TEXT = 20000;

/**
 * Split text into significant tokens: lower-cased, Unicode-aware, without
 * English stop words and one-character words. Runs of Han, kana and Thai are
 * split into character bigrams (a lone character stays as it is). Inside a
 * run that mixes hiragana with Han or katakana, bigrams made only of hiragana
 * are left out: they are particles and verb endings, not content.
 * Duplicates are kept, in order.
 * @param {unknown} text
 * @returns {string[]}
 */
export function tokenize(text) {
  if (typeof text !== "string" || text === "") return [];
  let input = text.length > MAX_TOKEN_TEXT ? text.slice(0, MAX_TOKEN_TEXT) : text;
  try {
    input = input.normalize("NFKC");
  } catch {
    // Keep the text as it is.
  }
  input = input.toLowerCase();
  const tokens = [];
  RUN_RE.lastIndex = 0;
  let match;
  while ((match = RUN_RE.exec(input)) !== null) {
    if (match[1]) {
      const chars = Array.from(match[1]);
      if (chars.length === 1) {
        tokens.push(chars[0]);
        continue;
      }
      const mixed = !HIRAGANA_ONLY_RE.test(match[1]);
      for (let i = 0; i < chars.length - 1; i += 1) {
        const bigram = chars[i] + chars[i + 1];
        if (mixed && HIRAGANA_ONLY_RE.test(bigram)) continue;
        tokens.push(bigram);
      }
    } else {
      const word = match[2];
      if (Array.from(word).length < 2) continue;
      if (STOP_WORDS.has(word)) continue;
      tokens.push(word);
    }
  }
  return tokens;
}

function oneLine(value) {
  return String(value ?? "").replace(/\s*[\r\n]+\s*/g, " ");
}

function lineLength(memory) {
  return `- ${memory.key}: ${oneLine(memory.value)}`.length;
}

function stamp(memory) {
  const n = Number(memory.updatedAt);
  return Number.isFinite(n) ? n : 0;
}

function isCore(memory) {
  return memory.importance === "always" || memory.pinned === true;
}

function limit(value, fallback) {
  if (value === Infinity) return Infinity;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function byRecency(a, b) {
  return stamp(b) - stamp(a) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

/**
 * Query token weights: the prompt at full weight, up to two earlier prompts
 * at half weight.
 */
function queryWeights(prompt, recentPrompts) {
  /** @type {Map<string, number>} */
  const exact = new Map();
  const add = (text, weight) => {
    for (const token of tokenize(text)) {
      if ((exact.get(token) ?? 0) < weight) exact.set(token, weight);
    }
  };
  add(prompt, 1);
  const recent = Array.isArray(recentPrompts) ? recentPrompts.filter((p) => typeof p === "string").slice(-2) : [];
  for (const text of recent) add(text, RECENT_WEIGHT);
  /** @type {Map<string, number>} */
  const prefixes = new Map();
  for (const [token, weight] of exact) {
    if (!LATIN_LONG_RE.test(token)) continue;
    const prefix = token.slice(0, PREFIX_LEN);
    if ((prefixes.get(prefix) ?? 0) < weight) prefixes.set(prefix, weight);
  }
  return { exact, prefixes };
}

/**
 * Pick the memories to send with one message.
 *
 * `memories` must already be filtered for `enabled` and for the chat's labels.
 * `budget` is `{ coreChars, contextChars, maxContext }`, measured in characters
 * of `- key: value` lines. `dropped` lists the keys that were wanted but did
 * not fit (contextual memories that simply did not match are not listed).
 *
 * @param {Object} args
 * @param {Memory[]} args.memories
 * @param {string} args.prompt
 * @param {string[]} [args.recentPrompts]
 * @param {{ [key: string]: number }} [args.sent]  key -> updatedAt already sent in this conversation
 * @param {boolean} args.full  on a full send `sent` is ignored
 * @param {{ coreChars?: number, contextChars?: number, maxContext?: number }} args.budget
 * @param {number} args.now
 * @returns {{ core: Memory[], context: Array<{ memory: Memory, score: number }>, dropped: { core: string[], context: string[] } }}
 */
export function selectMemories({ memories, prompt, recentPrompts = [], sent = {}, full, budget, now } = {}) {
  const result = { core: [], context: [], dropped: { core: [], context: [] } };
  if (!Array.isArray(memories)) return result;

  const coreChars = limit(budget && budget.coreChars, 3000);
  const contextChars = limit(budget && budget.contextChars, 1500);
  const maxContext = limit(budget && budget.maxContext, 12);
  const sentMap = !full && sent && typeof sent === "object" ? sent : {};
  const time = Number.isFinite(Number(now)) ? Number(now) : 0;

  /** @type {Memory[]} */
  const valid = [];
  const seen = new Set();
  for (const memory of memories) {
    if (!memory || typeof memory !== "object") continue;
    if (typeof memory.key !== "string" || memory.key === "") continue;
    if (typeof memory.value !== "string" || memory.value.trim() === "") continue;
    if (memory.enabled === false) continue;
    if (seen.has(memory.key)) continue;
    seen.add(memory.key);
    valid.push(memory);
  }

  const eligible = valid.filter(
    (memory) => !(Object.hasOwn(sentMap, memory.key) && sentMap[memory.key] === stamp(memory)),
  );

  // Core: all of them, pinned first, then most recently updated, within the cap.
  const coreList = eligible
    .filter(isCore)
    .sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true) || byRecency(a, b));
  let used = 0;
  for (const memory of coreList) {
    const size = lineLength(memory);
    if (used + size > coreChars) {
      result.dropped.core.push(memory.key);
      continue;
    }
    used += size;
    result.core.push(memory);
  }

  const contextual = eligible.filter((memory) => !isCore(memory));
  if (contextual.length === 0) return result;

  // Score every contextual candidate. Document frequencies are counted over
  // all the memories that were passed in.
  const docs = new Map();
  /** @type {Map<string, number>} */
  const frequency = new Map();
  for (const memory of valid) {
    const keyTokens = new Set(tokenize(memory.key.replace(/_/g, " ")));
    const all = new Set(tokenize(memory.value));
    for (const token of keyTokens) all.add(token);
    docs.set(memory.key, { keyTokens, all });
    for (const token of all) frequency.set(token, (frequency.get(token) ?? 0) + 1);
  }
  const total = valid.length;
  const query = queryWeights(prompt, recentPrompts);

  const scored = contextual.map((memory) => {
    const doc = docs.get(memory.key);
    let score = 0;
    for (const token of doc.all) {
      let weight = query.exact.get(token) ?? 0;
      if (weight === 0 && LATIN_LONG_RE.test(token)) {
        weight = (query.prefixes.get(token.slice(0, PREFIX_LEN)) ?? 0) * PREFIX_WEIGHT;
      }
      if (weight === 0) continue;
      const idf = Math.log(1 + total / (frequency.get(token) ?? 1));
      score += weight * idf * (doc.keyTokens.has(token) ? KEY_WEIGHT : 1);
    }
    if (score > 0 && time - stamp(memory) <= FRESH_MS && stamp(memory) > 0) score *= FRESH_BOOST;
    return { memory, score };
  });
  scored.sort((a, b) => b.score - a.score || byRecency(a.memory, b.memory));

  const allSize = contextual.reduce((sum, memory) => sum + lineLength(memory), 0);
  if (full && allSize <= contextChars) {
    result.context = scored;
    return result;
  }

  let contextUsed = 0;
  for (const entry of scored) {
    if (entry.score <= 0) continue;
    const size = lineLength(entry.memory);
    if (result.context.length >= maxContext || contextUsed + size > contextChars) {
      result.dropped.context.push(entry.memory.key);
      continue;
    }
    contextUsed += size;
    result.context.push(entry);
  }
  return result;
}
