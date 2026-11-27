<script>
  import * as engine from "../engine.js";
  import { sanitizeKey, cleanValue } from "../../core/ids.js";
  import { ui, toast } from "./ui-state.svelte.js";
  import { t } from "../../lib/i18n.svelte.js";

  /** `proposal` is one item of store.state.pending. */
  let { proposal } = $props();

  let editing = $state(false);
  let busy = $state(false);
  let key = $state("");
  let value = $state("");
  let importance = $state("called");

  let uid = $derived(`dsm-v2-p-${proposal.pid}`);

  function startEdit() {
    key = proposal.key;
    value = proposal.value;
    importance = proposal.importance === "always" ? "always" : "called";
    editing = true;
  }

  async function run(action) {
    if (busy) return;
    busy = true;
    try {
      const ok = await action();
      if (ok === false) toast(t("v2.common.saveFailed"));
    } catch {
      toast(t("v2.common.saveFailed"));
    } finally {
      busy = false;
    }
  }

  function save() {
    return run(async () => {
      const ok = await engine.acceptProposal(proposal.pid);
      if (ok) toast(t("v2.memory.saved", { key: proposal.key }));
      return ok;
    });
  }

  function saveEdited() {
    const cleanKey = sanitizeKey(key);
    const cleanText = cleanValue(value);
    if (!cleanKey || !cleanText) {
      toast(t("v2.memory.needKeyValue"));
      return;
    }
    if (cleanKey !== proposal.key && Object.prototype.hasOwnProperty.call(ui.memories, cleanKey)) {
      toast(t("v2.memory.keyExists", { key: cleanKey }));
      return;
    }
    return run(async () => {
      const ok = await engine.acceptProposal(proposal.pid, { key: cleanKey, value: cleanText, importance });
      if (ok) toast(t("v2.memory.saved", { key: cleanKey }));
      return ok;
    });
  }

  function replaceSimilar() {
    return run(async () => {
      const ok = await engine.acceptProposal(proposal.pid, { replaceKey: proposal.similarKey });
      if (ok) toast(t("v2.memory.saved", { key: proposal.key }));
      return ok;
    });
  }

  function dismiss() {
    return run(() => engine.dismissProposal(proposal.pid));
  }
</script>

<div class="dsm-v2-card">
  {#if editing}
    <div class="dsm-v2-form">
      <label class="dsm-v2-field-label" for="{uid}-key">{t("v2.memory.key")}</label>
      <input id="{uid}-key" class="dsm-input" type="text" maxlength="64" bind:value={key} />
      <label class="dsm-v2-field-label" for="{uid}-value">{t("v2.memory.value")}</label>
      <textarea id="{uid}-value" class="dsm-input dsm-v2-textarea" maxlength="500" bind:value></textarea>
      <label class="dsm-v2-field-label" for="{uid}-imp">{t("v2.memory.type")}</label>
      <select id="{uid}-imp" class="dsm-v2-select dsm-v2-select--wide" bind:value={importance}>
        <option value="always">{t("v2.memory.coreOption")}</option>
        <option value="called">{t("v2.memory.contextualOption")}</option>
      </select>
      <div class="dsm-v2-actions">
        <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" onclick={() => (editing = false)}>{t("v2.common.cancel")}</button>
        <button type="button" class="dsm-btn dsm-v2-btn-sm" disabled={busy} onclick={saveEdited}>{t("v2.common.save")}</button>
      </div>
    </div>
  {:else}
    <div class="dsm-v2-card-head">
      <span class="dsm-v2-key">{proposal.key}</span>
      <span class="dsm-v2-chip" class:dsm-v2-chip--accent={proposal.kind !== "update"}>
        {proposal.kind === "update" ? t("v2.cards.update") : t("v2.cards.new")}
      </span>
      <span class="dsm-v2-chip">{proposal.importance === "always" ? t("v2.memory.core") : t("v2.memory.contextual")}</span>
    </div>
    <div class="dsm-v2-value">{proposal.value}</div>
    {#if proposal.kind === "update" && proposal.previousValue}
      <div class="dsm-v2-note dsm-v2-clip">{t("v2.cards.was", { value: proposal.previousValue })}</div>
    {/if}
    {#if proposal.similarKey}
      <div class="dsm-v2-note">
        {t("v2.cards.similar", { key: proposal.similarKey })}
        <button type="button" class="dsm-v2-link" disabled={busy} onclick={replaceSimilar}>{t("v2.cards.replace")}</button>
      </div>
    {/if}
    <div class="dsm-v2-actions">
      <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" disabled={busy} onclick={dismiss}>{t("v2.cards.dismiss")}</button>
      <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" disabled={busy} onclick={startEdit}>{t("v2.common.edit")}</button>
      <button type="button" class="dsm-btn dsm-v2-btn-sm" disabled={busy} onclick={save}>{t("v2.common.save")}</button>
    </div>
  {/if}
</div>
