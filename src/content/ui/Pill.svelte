<script>
  import { onMount } from "svelte";
  import * as engine from "../engine.js";
  import { ui, toast, openPanel, labelsOf } from "./ui-state.svelte.js";
  import { t } from "../../lib/i18n.svelte.js";

  let { position = "bottom-right" } = $props();

  let open = $state(false);
  let wrap = $state(null);

  let labels = $derived(labelsOf(ui.memories));
  let allLabels = $derived(ui.chat.labels === null);
  let memoryOn = $derived(!ui.chat.memoryOff);

  function skillOn(skill) {
    const override = ui.chat.skillOverrides[skill.id];
    return typeof override === "boolean" ? override : Boolean(skill.active);
  }

  function setMemory(on) {
    engine.setChatControls({ memoryOff: !on });
  }

  function setAllLabels(all) {
    engine.setChatControls({ labels: all ? null : [] });
  }

  function toggleLabel(label, on) {
    const current = new Set(ui.chat.labels || []);
    if (on) current.add(label);
    else current.delete(label);
    engine.setChatControls({ labels: [...current] });
  }

  function toggleSkill(skill, on) {
    const overrides = { ...ui.chat.skillOverrides };
    if (on === Boolean(skill.active)) delete overrides[skill.id];
    else overrides[skill.id] = on;
    engine.setChatControls({ skillOverrides: overrides });
  }

  function resend() {
    engine.resendInThisChat();
    toast(t("v2.pill.resendDone"));
  }

  function openFull(tab) {
    open = false;
    openPanel(tab);
  }

  function onKey(event) {
    if (open && event.key === "Escape") open = false;
  }

  // The UI lives in a closed shadow root, so at the window a press inside it
  // is reported with the shadow host as its target, wherever it landed. The
  // wrapper's own listener runs first and says whether the press was ours.
  let pressedInside = false;

  function onPointer() {
    const inside = pressedInside;
    pressedInside = false;
    if (open && !inside) open = false;
  }

  onMount(() => {
    // The panel can also be opened from the site menu or with Alt+M.
    const close = () => (open = false);
    window.addEventListener("dsm:open", close);
    const mark = () => (pressedInside = true);
    if (wrap) wrap.addEventListener("pointerdown", mark);
    return () => {
      window.removeEventListener("dsm:open", close);
      if (wrap) wrap.removeEventListener("pointerdown", mark);
    };
  });
</script>

<svelte:window onkeydown={onKey} onpointerdown={onPointer} />

<div class="dsm-v2-pill-wrap" bind:this={wrap}>
  {#if open}
    <div class="dsm-v2-popover dsm-v2-popover--{position}" role="dialog" aria-label={t("v2.pill.title")}>
      <div class="dsm-v2-pop-head">
        <strong>{t("v2.pill.title")}</strong>
        <span class="dsm-v2-note">
          <span class="dsm-v2-dot dsm-v2-dot--{ui.health.level}" aria-hidden="true"></span>
          {ui.health.message}
        </span>
      </div>

      {#if !ui.settings.enabled}
        <p class="dsm-v2-warning">{t("v2.pill.masterOff")}</p>
      {/if}

      <label class="dsm-v2-check dsm-v2-check--strong">
        <input type="checkbox" checked={memoryOn} onchange={(e) => setMemory(e.currentTarget.checked)} />
        <span>{t("v2.pill.memoryOn")}</span>
      </label>

      {#if labels.length}
        <fieldset class="dsm-v2-group" disabled={!memoryOn}>
          <legend>{t("v2.pill.labels")}</legend>
          <label class="dsm-v2-check">
            <input type="checkbox" checked={allLabels} onchange={(e) => setAllLabels(e.currentTarget.checked)} />
            <span>{t("v2.pill.allLabels")}</span>
          </label>
          {#if !allLabels}
            {#each labels as label (label)}
              <label class="dsm-v2-check dsm-v2-check--indent">
                <input type="checkbox" checked={ui.chat.labels.includes(label)} onchange={(e) => toggleLabel(label, e.currentTarget.checked)} />
                <span>{label}</span>
              </label>
            {/each}
            <p class="dsm-v2-note">{t("v2.pill.labelsHint")}</p>
          {/if}
        </fieldset>
      {/if}

      {#if ui.skills.length}
        <fieldset class="dsm-v2-group" disabled={!memoryOn}>
          <legend>{t("v2.pill.skills")}</legend>
          {#each ui.skills as skill (skill.id)}
            <label class="dsm-v2-check">
              <input type="checkbox" checked={skillOn(skill)} onchange={(e) => toggleSkill(skill, e.currentTarget.checked)} />
              <span>{skill.name}</span>
            </label>
          {/each}
        </fieldset>
      {/if}

      {#if ui.chat.started}
        <p class="dsm-v2-note">{t("v2.pill.sentCount", { n: ui.chat.sentCount, turns: ui.chat.turns })}</p>
      {:else}
        <p class="dsm-v2-note">{t("v2.pill.notStarted")}</p>
      {/if}

      <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm dsm-v2-block" disabled={!ui.chat.started} onclick={resend}>
        {t("v2.pill.resend")}
      </button>

      {#if ui.pending.length}
        <button type="button" class="dsm-v2-link" onclick={() => openFull("memory")}>
          {t("v2.pill.pending", { n: ui.pending.length })}
        </button>
      {/if}

      <button type="button" class="dsm-btn dsm-v2-btn-sm dsm-v2-block" onclick={() => openFull(null)}>
        {t("v2.pill.openPanel")}
      </button>
    </div>
  {/if}

  <button
    type="button"
    class="dsm-v2-pill"
    class:dsm-v2-pill--off={!ui.settings.enabled || !memoryOn}
    title={ui.health.message}
    aria-label={t("v2.pill.aria", { status: ui.health.message })}
    aria-expanded={open}
    onclick={() => (open = !open)}
  >
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M4 6c0-1.66 3.58-3 8-3s8 1.34 8 3-3.58 3-8 3-8-1.34-8-3zM4 6v6c0 1.66 3.58 3 8 3s8-1.34 8-3V6M4 12v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6" />
    </svg>
    <span class="dsm-v2-dot dsm-v2-pill-dot dsm-v2-dot--{ui.health.level}" aria-hidden="true"></span>
    {#if ui.pending.length}
      <span class="dsm-v2-badge dsm-v2-pill-badge">{ui.pending.length}</span>
    {/if}
  </button>
</div>
