<script>
  import { onMount } from "svelte";
  import * as store from "../store.js";
  import { buildBackup, parseBackup, mergeMemories, parseAssistantExport, EXPORT_PROMPT } from "../../core/model.js";
  import { sanitizeKey, cleanValue, normalizeImportance } from "../../core/ids.js";
  import { buildTimestamp, makeId } from "../../lib/utils/helpers.js";
  import { ui, toast } from "./ui-state.svelte.js";
  import { t } from "../../lib/i18n.svelte.js";

  const MAX_FILE_BYTES = 20 * 1024 * 1024;
  const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

  let fileInput = $state(null);
  let busy = $state(false);

  // Restore: a parsed file waiting for the user's choice.
  /** @type {{ kind: string, name: string, settings: object | null, memories: object | null, skills: object[] | null, pending: object[] | null } | null} */
  let staged = $state.raw(null);
  let restoreError = $state("");
  let confirmReplace = $state(false);

  // Import from another assistant.
  let pasted = $state("");
  /** @type {Array<{ key: string, value: string, importance: string }> | null} */
  let parsed = $state.raw(null);
  let importError = $state("");
  let copied = $state(false);

  let hasLegacy = $state(false);
  let deleteWord = $state("");

  let memoryCount = $derived(Object.keys(ui.memories).length);
  let wordNeeded = $derived(t("v2.backup.deleteWord"));

  onMount(() => {
    let alive = true;
    store
      .hasLegacyDb()
      .then((yes) => {
        if (alive) hasLegacy = Boolean(yes);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  });

  async function guarded(fn) {
    if (busy) return;
    busy = true;
    try {
      await fn();
    } catch {
      toast(t("v2.common.saveFailed"));
    } finally {
      busy = false;
    }
  }

  // ── Download ──

  function download() {
    try {
      const { meta, settings, memories, skills, pending } = store.state;
      const data = buildBackup({ meta, settings, memories, skills, pending }, Date.now());
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const href = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = href;
      link.download = `deepseek-memory-backup-${buildTimestamp()}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(href), 10000);
    } catch {
      toast(t("v2.backup.downloadFailed"));
    }
  }

  // ── Restore ──

  const isMap = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

  /** Bring the three kinds of backup into one shape. */
  function stage(result, name) {
    const data = result.data;
    if (result.kind === "v2") {
      return {
        kind: "v2",
        name,
        settings: isMap(data && data.settings) ? data.settings : null,
        memories: isMap(data && data.memories) ? data.memories : {},
        skills: Array.isArray(data && data.skills) ? data.skills : [],
        pending: Array.isArray(data && data.pending) ? data.pending : [],
      };
    }
    if (result.kind === "v1-memories") {
      const wrapped = isMap(data) && isMap(data.memories) && typeof data.memories.value !== "string";
      const memories = wrapped ? data.memories : data;
      return { kind: result.kind, name, settings: null, memories: isMap(memories) ? memories : {}, skills: null, pending: null };
    }
    const skills = Array.isArray(data) ? data : data && Array.isArray(data.skills) ? data.skills : [];
    return { kind: result.kind, name, settings: null, memories: null, skills, pending: null };
  }

  async function onFile(event) {
    const input = event.currentTarget;
    const file = input.files && input.files[0];
    input.value = "";
    staged = null;
    restoreError = "";
    confirmReplace = false;
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      restoreError = t("v2.backup.badFile");
      return;
    }
    try {
      const result = parseBackup(await file.text());
      if (!result || !result.ok) {
        restoreError = t("v2.backup.badFile") + (result && result.error ? ` (${result.error})` : "");
        return;
      }
      staged = stage(result, file.name);
    } catch {
      restoreError = t("v2.backup.badFile");
    }
  }

  function mergeSkillLists(current, incoming) {
    const seen = new Set(current.map((s) => `${s.name}\u0000${s.content}`));
    const ids = new Set(current.map((s) => s.id));
    const out = [...current];
    for (const skill of incoming) {
      if (!skill || typeof skill.content !== "string" || !skill.content.trim()) continue;
      const signature = `${skill.name}\u0000${skill.content}`;
      if (seen.has(signature)) continue;
      seen.add(signature);
      const id = skill.id && !ids.has(skill.id) ? skill.id : makeId();
      ids.add(id);
      out.push({ ...skill, id, updatedAt: Date.now() });
    }
    return out;
  }

  function restoreMerge() {
    const job = staged;
    if (!job) return;
    return guarded(async () => {
      let counts = { added: 0, updated: 0 };
      let skillsAdded = 0;
      if (job.memories) {
        await store.update("memories", (current) => {
          const result = mergeMemories(current, job.memories, "merge");
          counts = { added: result.added || 0, updated: result.updated || 0 };
          return result.memories;
        });
      }
      if (job.skills && job.skills.length) {
        await store.update("skills", (current) => {
          const next = mergeSkillLists(current, job.skills);
          skillsAdded = next.length - current.length;
          return next;
        });
      }
      staged = null;
      toast(t("v2.backup.merged", { added: counts.added, updated: counts.updated, skills: skillsAdded }));
    });
  }

  function restoreReplace() {
    const job = staged;
    if (!job || job.kind !== "v2") return;
    return guarded(async () => {
      await store.replaceAll({
        settings: job.settings || undefined,
        memories: job.memories || {},
        skills: job.skills || [],
        pending: job.pending || [],
      });
      staged = null;
      confirmReplace = false;
      toast(t("v2.backup.replaced"));
    });
  }

  // ── Import from another assistant ──

  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(EXPORT_PROMPT);
      copied = true;
      setTimeout(() => (copied = false), 2000);
    } catch {
      toast(t("v2.backup.copyFailed"));
    }
  }

  function preview() {
    importError = "";
    parsed = null;
    if (!pasted.trim()) {
      importError = t("v2.backup.pasteFirst");
      return;
    }
    let items = [];
    try {
      items = parseAssistantExport(pasted) || [];
    } catch {
      items = [];
    }
    const seen = new Set();
    const clean = [];
    for (const item of items) {
      const key = sanitizeKey(item && item.key);
      const value = cleanValue(item && item.value);
      if (!key || !value || seen.has(key)) continue;
      seen.add(key);
      clean.push({ key, value, importance: normalizeImportance(item.importance) });
    }
    if (!clean.length) {
      importError = t("v2.backup.nothingFound");
      return;
    }
    parsed = clean;
  }

  function importParsed() {
    const items = parsed;
    if (!items || !items.length) return;
    return guarded(async () => {
      const now = Date.now();
      let counts = { added: 0, updated: 0 };
      await store.update("memories", (current) => {
        const incoming = {};
        for (const item of items) {
          // An existing memory keeps its label, switch and pin; only the text is imported.
          const old = has(current, item.key) ? current[item.key] : null;
          incoming[item.key] = {
            value: item.value,
            importance: item.importance,
            label: old ? old.label || "" : "",
            enabled: old ? old.enabled !== false : true,
            pinned: old ? Boolean(old.pinned) : false,
            createdAt: now,
            updatedAt: now,
            lastUsedAt: 0,
            useCount: 0,
            source: "import",
          };
        }
        const result = mergeMemories(current, incoming, "merge");
        counts = { added: result.added || 0, updated: result.updated || 0 };
        return result.memories;
      });
      parsed = null;
      pasted = "";
      toast(t("v2.backup.merged", { added: counts.added, updated: counts.updated, skills: 0 }));
    });
  }

  // ── Housekeeping ──

  function forgetSent() {
    return guarded(async () => {
      await store.clearSessions();
      toast(t("v2.backup.forgot"));
    });
  }

  function deleteLegacy() {
    return guarded(async () => {
      const ok = await store.deleteLegacyDb();
      hasLegacy = ok ? false : await store.hasLegacyDb();
      toast(ok ? t("v2.backup.legacyDeleted") : t("v2.backup.legacyFailed"));
    });
  }

  function deleteAll() {
    if (deleteWord.trim() !== wordNeeded) return;
    return guarded(async () => {
      await store.update("memories", () => ({}));
      deleteWord = "";
      toast(t("v2.backup.allDeleted"));
    });
  }
</script>

<section class="dsm-v2-section">
  <h3 class="dsm-v2-h">{t("v2.backup.downloadTitle")}</h3>
  <p class="dsm-v2-note">{t("v2.backup.downloadHint")}</p>
  <button type="button" class="dsm-btn dsm-v2-btn-sm" onclick={download}>{t("v2.backup.download")}</button>
</section>

<section class="dsm-v2-section">
  <h3 class="dsm-v2-h">{t("v2.backup.restoreTitle")}</h3>
  <p class="dsm-v2-note">{t("v2.backup.restoreHint")}</p>
  <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" onclick={() => fileInput && fileInput.click()}>{t("v2.backup.chooseFile")}</button>
  <input class="dsm-v2-file" type="file" accept=".json,application/json" aria-label={t("v2.backup.chooseFile")} bind:this={fileInput} onchange={onFile} />
  {#if restoreError}
    <p class="dsm-v2-error" role="alert">{restoreError}</p>
  {/if}
  {#if staged}
    <div class="dsm-v2-box">
      <div class="dsm-v2-name dsm-v2-clip">{staged.name}</div>
      <div class="dsm-v2-note">
        {t(`v2.backup.kind.${staged.kind}`)} ·
        {t("v2.backup.contains", { memories: staged.memories ? Object.keys(staged.memories).length : 0, skills: staged.skills ? staged.skills.length : 0 })}
      </div>
      {#if confirmReplace}
        <p class="dsm-v2-warning">{t("v2.backup.replaceWarning")}</p>
        <div class="dsm-v2-actions">
          <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" onclick={() => (confirmReplace = false)}>{t("v2.common.cancel")}</button>
          <button type="button" class="dsm-btn-danger dsm-v2-btn-sm" disabled={busy} onclick={restoreReplace}>{t("v2.backup.replaceConfirm")}</button>
        </div>
      {:else}
        <div class="dsm-v2-actions">
          <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" onclick={() => (staged = null)}>{t("v2.common.cancel")}</button>
          {#if staged.kind === "v2"}
            <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" disabled={busy} onclick={() => (confirmReplace = true)}>{t("v2.backup.replace")}</button>
          {/if}
          <button type="button" class="dsm-btn dsm-v2-btn-sm" disabled={busy} onclick={restoreMerge}>{t("v2.backup.merge")}</button>
        </div>
        <p class="dsm-v2-note">{staged.kind === "v2" ? t("v2.backup.mergeOrReplaceHint") : t("v2.backup.mergeHint")}</p>
      {/if}
    </div>
  {/if}
</section>

<section class="dsm-v2-section">
  <h3 class="dsm-v2-h">{t("v2.backup.assistantTitle")}</h3>
  <p class="dsm-v2-note">{t("v2.backup.assistantStep1")}</p>
  <textarea class="dsm-input dsm-v2-textarea" readonly aria-label={t("v2.backup.promptLabel")} value={EXPORT_PROMPT}></textarea>
  <div class="dsm-v2-actions dsm-v2-actions--start">
    <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" onclick={copyPrompt}>{copied ? t("v2.backup.copied") : t("v2.backup.copy")}</button>
  </div>
  <label class="dsm-v2-note" for="dsm-v2-b-paste">{t("v2.backup.assistantStep2")}</label>
  <textarea id="dsm-v2-b-paste" class="dsm-input dsm-v2-textarea" placeholder={t("v2.backup.pastePlaceholder")} bind:value={pasted} oninput={() => (parsed = null)}></textarea>
  {#if importError}
    <p class="dsm-v2-error" role="alert">{importError}</p>
  {/if}
  {#if parsed}
    <div class="dsm-v2-box">
      <div class="dsm-v2-note">{t("v2.backup.found", { n: parsed.length })}</div>
      <ul class="dsm-v2-preview">
        {#each parsed as item (item.key)}
          <li>
            <span class="dsm-v2-key">{item.key}</span>
            {#if has(ui.memories, item.key)}
              <span class="dsm-v2-chip dsm-v2-chip--warn">{t("v2.backup.exists")}</span>
            {/if}
            <span class="dsm-v2-chip">{item.importance === "always" ? t("v2.memory.core") : t("v2.memory.contextual")}</span>
            <div class="dsm-v2-value">{item.value}</div>
          </li>
        {/each}
      </ul>
      <div class="dsm-v2-actions">
        <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" onclick={() => (parsed = null)}>{t("v2.common.cancel")}</button>
        <button type="button" class="dsm-btn dsm-v2-btn-sm" disabled={busy} onclick={importParsed}>{t("v2.backup.importN", { n: parsed.length })}</button>
      </div>
    </div>
  {:else}
    <div class="dsm-v2-actions dsm-v2-actions--start">
      <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" onclick={preview}>{t("v2.backup.preview")}</button>
    </div>
  {/if}
</section>

<section class="dsm-v2-section">
  <h3 class="dsm-v2-h">{t("v2.backup.forgetTitle")}</h3>
  <p class="dsm-v2-note">{t("v2.backup.forgetHint")}</p>
  <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" disabled={busy} onclick={forgetSent}>{t("v2.backup.forget")}</button>
</section>

{#if hasLegacy}
  <section class="dsm-v2-section">
    <h3 class="dsm-v2-h">{t("v2.backup.legacyTitle")}</h3>
    <p class="dsm-v2-note">{t("v2.backup.legacyHint")}</p>
    <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" disabled={busy} onclick={deleteLegacy}>{t("v2.backup.legacyDelete")}</button>
  </section>
{/if}

<section class="dsm-v2-section dsm-v2-section--danger">
  <h3 class="dsm-v2-h">{t("v2.backup.deleteAllTitle")}</h3>
  <label class="dsm-v2-note" for="dsm-v2-b-word">{t("v2.backup.deleteAllHint", { n: memoryCount, word: wordNeeded })}</label>
  <div class="dsm-v2-url-row">
    <input id="dsm-v2-b-word" class="dsm-input" type="text" autocomplete="off" placeholder={wordNeeded} bind:value={deleteWord} />
    <button type="button" class="dsm-btn-danger dsm-v2-btn-sm" disabled={busy || deleteWord.trim() !== wordNeeded || memoryCount === 0} onclick={deleteAll}>
      {t("v2.backup.deleteAll")}
    </button>
  </div>
</section>
