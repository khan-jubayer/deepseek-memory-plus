<script>
  import * as store from "../store.js";
  import * as engine from "../engine.js";
  import { sanitizeKey, cleanValue, normalizeImportance } from "../../core/ids.js";
  import ProposalCard from "./ProposalCard.svelte";
  import { ui, toast, ago, labelsOf, isCore } from "./ui-state.svelte.js";
  import { t } from "../../lib/i18n.svelte.js";

  const MAX_VALUE = 500;
  const MAX_LABEL = 40;
  const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

  let search = $state("");
  let labelFilter = $state("*"); // "*" = all, "" = no label, otherwise the label
  let typeFilter = $state("all"); // all | core | contextual
  let sort = $state("updated"); // updated | used | key

  // One editor at a time: "" = closed, "+" = adding, otherwise the key being edited.
  let editing = $state("");
  let form = $state({ key: "", value: "", importance: "called", label: "" });
  let formError = $state("");
  let confirmDelete = $state("");

  let labels = $derived(labelsOf(ui.memories));
  let total = $derived(Object.keys(ui.memories).length);

  let rows = $derived.by(() => {
    const query = search.trim().toLowerCase();
    const list = [];
    for (const [key, record] of Object.entries(ui.memories)) {
      if (!record) continue;
      if (labelFilter !== "*" && (record.label || "") !== labelFilter) continue;
      if (typeFilter === "core" && !isCore(record)) continue;
      if (typeFilter === "contextual" && isCore(record)) continue;
      if (query && !key.includes(query) && !String(record.value).toLowerCase().includes(query) && !String(record.label || "").toLowerCase().includes(query)) continue;
      list.push({ key, ...record });
    }
    if (sort === "key") list.sort((a, b) => a.key.localeCompare(b.key));
    else if (sort === "used") list.sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0) || a.key.localeCompare(b.key));
    else list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.key.localeCompare(b.key));
    return list;
  });

  function cleanLabel(input) {
    return cleanValue(String(input ?? "").replace(/\s+/g, " "), MAX_LABEL);
  }

  function startAdd() {
    form = { key: "", value: "", importance: "called", label: labelFilter !== "*" ? labelFilter : "" };
    formError = "";
    editing = "+";
  }

  function startEdit(row) {
    form = { key: row.key, value: row.value, importance: row.importance === "always" ? "always" : "called", label: row.label || "" };
    formError = "";
    editing = row.key;
  }

  function closeEditor() {
    editing = "";
    formError = "";
  }

  async function write(fn) {
    try {
      await store.update("memories", fn);
      return true;
    } catch {
      toast(t("v2.common.saveFailed"));
      return false;
    }
  }

  async function submit() {
    const key = sanitizeKey(form.key);
    const value = cleanValue(form.value, MAX_VALUE);
    const importance = normalizeImportance(form.importance);
    const label = cleanLabel(form.label);
    if (!key || !value) {
      formError = t("v2.memory.needKeyValue");
      return;
    }
    const original = editing === "+" ? null : editing;
    if (key !== original && has(store.state.memories, key)) {
      formError = t("v2.memory.keyExists", { key });
      return;
    }
    const now = Date.now();
    let clash = false;
    const ok = await write((memories) => {
      // Another tab may have added the same key in the meantime.
      if (key !== original && has(memories, key)) {
        clash = true;
        return memories;
      }
      const before = original && has(memories, original) ? memories[original] : null;
      const changed = !before || before.value !== value || key !== original;
      if (original && key !== original) delete memories[original];
      memories[key] = {
        value,
        importance,
        label,
        enabled: before ? before.enabled !== false : true,
        pinned: before ? Boolean(before.pinned) : false,
        createdAt: before ? before.createdAt : now,
        updatedAt: changed ? now : before.updatedAt,
        lastUsedAt: before && key === original ? before.lastUsedAt || 0 : 0,
        useCount: before && key === original ? before.useCount || 0 : 0,
        source: before ? before.source : "manual",
      };
      return memories;
    });
    if (clash) {
      formError = t("v2.memory.keyExists", { key });
      return;
    }
    if (ok) {
      toast(t("v2.memory.saved", { key }));
      closeEditor();
    }
  }

  function patch(key, change) {
    return write((memories) => {
      if (has(memories, key)) Object.assign(memories[key], change);
      return memories;
    });
  }

  async function remove(key) {
    confirmDelete = "";
    const ok = await write((memories) => {
      delete memories[key];
      return memories;
    });
    if (ok) toast(t("v2.memory.deleted", { key }));
  }

  function dismissAll() {
    engine.dismissAllProposals().catch(() => toast(t("v2.common.saveFailed")));
  }

  function usage(row) {
    if (!row.useCount) return t("v2.memory.neverSent");
    return t("v2.memory.used", { n: row.useCount, when: ago(row.lastUsedAt, ui.now) });
  }

  function sourceName(source) {
    return t(`v2.memory.source.${["manual", "model", "import"].includes(source) ? source : "manual"}`);
  }
</script>

{#snippet editor()}
  <form class="dsm-inline-editor dsm-v2-form" onsubmit={(e) => { e.preventDefault(); submit(); }}>
    <label class="dsm-v2-field-label" for="dsm-v2-m-key">{t("v2.memory.key")}</label>
    <input id="dsm-v2-m-key" class="dsm-input" type="text" maxlength="64" placeholder={t("v2.memory.keyPlaceholder")} bind:value={form.key} />
    <label class="dsm-v2-field-label" for="dsm-v2-m-value">
      {t("v2.memory.value")} <span class="dsm-v2-note">{form.value.length}/{MAX_VALUE}</span>
    </label>
    <textarea id="dsm-v2-m-value" class="dsm-input dsm-v2-textarea" maxlength={MAX_VALUE} placeholder={t("v2.memory.valuePlaceholder")} bind:value={form.value}></textarea>
    <div class="dsm-v2-form-row">
      <div>
        <label class="dsm-v2-field-label" for="dsm-v2-m-imp">{t("v2.memory.type")}</label>
        <select id="dsm-v2-m-imp" class="dsm-v2-select dsm-v2-select--wide" bind:value={form.importance}>
          <option value="always">{t("v2.memory.coreOption")}</option>
          <option value="called">{t("v2.memory.contextualOption")}</option>
        </select>
      </div>
      <div>
        <label class="dsm-v2-field-label" for="dsm-v2-m-label">{t("v2.memory.label")}</label>
        <input id="dsm-v2-m-label" class="dsm-input" type="text" maxlength={MAX_LABEL} list="dsm-v2-m-labels" placeholder={t("v2.memory.labelPlaceholder")} bind:value={form.label} />
        <datalist id="dsm-v2-m-labels">
          {#each labels as label}
            <option value={label}></option>
          {/each}
        </datalist>
      </div>
    </div>
    {#if formError}
      <p class="dsm-v2-error" role="alert">{formError}</p>
    {/if}
    <div class="dsm-v2-actions">
      <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" onclick={closeEditor}>{t("v2.common.cancel")}</button>
      <button type="submit" class="dsm-btn dsm-v2-btn-sm">{t("v2.common.save")}</button>
    </div>
  </form>
{/snippet}

{#if ui.pending.length}
  <section class="dsm-v2-section" aria-label={t("v2.memory.pendingTitle")}>
    <div class="dsm-v2-row-head">
      <h3 class="dsm-v2-h">{t("v2.memory.pendingTitle")} ({ui.pending.length})</h3>
      <button type="button" class="dsm-v2-link" onclick={dismissAll}>{t("v2.memory.dismissAll")}</button>
    </div>
    <div class="dsm-v2-pending">
      {#each ui.pending as proposal (proposal.pid)}
        <ProposalCard {proposal} />
      {/each}
    </div>
  </section>
{/if}

<div class="dsm-v2-row-head">
  <h3 class="dsm-v2-h">{t("v2.memory.title")} ({total})</h3>
  <button type="button" class="dsm-btn dsm-v2-btn-sm" onclick={startAdd}>{t("v2.memory.add")}</button>
</div>

<div class="dsm-v2-toolbar">
  <input class="dsm-input dsm-v2-search" type="search" aria-label={t("v2.memory.search")} placeholder={t("v2.memory.search")} bind:value={search} />
  <select class="dsm-v2-select" aria-label={t("v2.memory.filterLabel")} bind:value={labelFilter}>
    <option value="*">{t("v2.memory.allLabels")}</option>
    <option value="">{t("v2.memory.noLabel")}</option>
    {#each labels as label}
      <option value={label}>{label}</option>
    {/each}
  </select>
  <select class="dsm-v2-select" aria-label={t("v2.memory.filterType")} bind:value={typeFilter}>
    <option value="all">{t("v2.memory.allTypes")}</option>
    <option value="core">{t("v2.memory.core")}</option>
    <option value="contextual">{t("v2.memory.contextual")}</option>
  </select>
  <select class="dsm-v2-select" aria-label={t("v2.memory.sort")} bind:value={sort}>
    <option value="updated">{t("v2.memory.sortUpdated")}</option>
    <option value="used">{t("v2.memory.sortUsed")}</option>
    <option value="key">{t("v2.memory.sortKey")}</option>
  </select>
</div>

{#if editing === "+"}
  {@render editor()}
{/if}

<div class="dsm-list">
  {#if total === 0}
    <p class="dsm-empty">{t("v2.memory.empty")}</p>
  {:else if rows.length === 0}
    <p class="dsm-empty">{t("v2.memory.noMatch")}</p>
  {/if}
  {#each rows as row (row.key)}
    {#if editing === row.key}
      {@render editor()}
    {:else}
      <div class="dsm-v2-item" class:dsm-v2-item--off={!row.enabled}>
        <div class="dsm-v2-item-main">
          <div class="dsm-v2-card-head">
            <span class="dsm-v2-key">{row.key}</span>
            <span class="dsm-v2-chip" class:dsm-v2-chip--accent={isCore(row)}>{isCore(row) ? t("v2.memory.core") : t("v2.memory.contextual")}</span>
            {#if row.label}
              <span class="dsm-v2-chip dsm-v2-chip--label">{row.label}</span>
            {/if}
          </div>
          <div class="dsm-v2-value">{row.value}</div>
          <div class="dsm-v2-note">{usage(row)} · {sourceName(row.source)} · {t("v2.memory.updated", { when: ago(row.updatedAt, ui.now) })}</div>
        </div>
        <div class="dsm-v2-item-side">
          <label class="dsm-switch" title={t("v2.memory.enabled")}>
            <input type="checkbox" aria-label={t("v2.memory.enabledFor", { key: row.key })} checked={row.enabled} onchange={(e) => patch(row.key, { enabled: e.currentTarget.checked })} />
            <span class="dsm-switch-track"></span>
          </label>
          <div class="dsm-v2-item-buttons">
            <button
              type="button"
              class="dsm-v2-icon-btn"
              class:dsm-v2-icon-btn--on={row.pinned}
              aria-pressed={Boolean(row.pinned)}
              title={row.pinned ? t("v2.memory.unpin") : t("v2.memory.pin")}
              aria-label={row.pinned ? t("v2.memory.unpin") : t("v2.memory.pin")}
              onclick={() => patch(row.key, { pinned: !row.pinned })}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill={row.pinned ? "currentColor" : "none"} stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5M9 3h6l-1 6 4 4v2H6v-2l4-4-1-6z" /></svg>
            </button>
            {#if confirmDelete === row.key}
              <button type="button" class="dsm-btn-danger dsm-v2-btn-sm" onclick={() => remove(row.key)}>{t("v2.common.confirmDelete")}</button>
              <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" onclick={() => (confirmDelete = "")}>{t("v2.common.cancel")}</button>
            {:else}
              <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" onclick={() => startEdit(row)}>{t("v2.common.edit")}</button>
              <button type="button" class="dsm-btn-danger dsm-v2-btn-sm" onclick={() => (confirmDelete = row.key)}>{t("v2.common.delete")}</button>
            {/if}
          </div>
        </div>
      </div>
    {/if}
  {/each}
</div>
