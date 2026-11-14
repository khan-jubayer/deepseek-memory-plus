<script>
  import { onMount } from "svelte";
  import GeneralTab from "./GeneralTab.svelte";
  import MemoryTab from "./MemoryTab.svelte";
  import SkillsTab from "./SkillsTab.svelte";
  import ActivityTab from "./ActivityTab.svelte";
  import BackupTab from "./BackupTab.svelte";
  import { ui } from "./ui-state.svelte.js";
  import { t } from "../../lib/i18n.svelte.js";

  let { tab = $bindable("general"), onclose } = $props();

  let modal = $state(null);

  const TABS = [
    { id: "general", icon: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" },
    { id: "memory", icon: "M4 6c0-1.66 3.58-3 8-3s8 1.34 8 3-3.58 3-8 3-8-1.34-8-3zM4 6v6c0 1.66 3.58 3 8 3s8-1.34 8-3V6M4 12v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6" },
    { id: "skills", icon: "M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" },
    { id: "activity", icon: "M22 12h-4l-3 9L9 3l-3 9H2" },
    { id: "backup", icon: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3" },
  ];

  function onKey(event) {
    if (event.key === "Escape") {
      event.stopPropagation();
      onclose();
    }
  }

  function onOverlay(event) {
    if (event.target === event.currentTarget) onclose();
  }

  onMount(() => {
    if (modal) modal.focus();
  });
</script>

<svelte:window onkeydown={onKey} />

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="dsm-overlay" onclick={onOverlay}>
  <div class="dsm-modal dsm-v2-modal" role="dialog" aria-modal="true" aria-label={t("v2.panel.title")} tabindex="-1" bind:this={modal}>
    <div class="dsm-header">
      <h2 class="dsm-title">{t("v2.panel.title")}</h2>
      <button class="dsm-close" type="button" onclick={onclose} aria-label={t("v2.common.close")}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M14.187 13.127l-1.06 1.06L1.813 2.873l1.06-1.06z" fill="currentColor"/><path d="M13.127 1.813l1.06 1.06L2.873 14.187l-1.06-1.06z" fill="currentColor"/></svg>
      </button>
    </div>
    <div class="dsm-body">
      <nav class="dsm-sidebar" aria-label={t("v2.panel.title")}>
        {#each TABS as item (item.id)}
          <button
            type="button"
            class="dsm-nav"
            class:dsm-nav-active={tab === item.id}
            aria-current={tab === item.id ? "page" : undefined}
            title={t(`v2.tabs.${item.id}`)}
            onclick={() => (tab = item.id)}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={item.icon} /></svg>
            <span>{t(`v2.tabs.${item.id}`)}</span>
            {#if item.id === "memory" && ui.pending.length}
              <em class="dsm-v2-badge">{ui.pending.length}</em>
            {/if}
          </button>
        {/each}
      </nav>
      <div class="dsm-content dsm-v2-content">
        {#if tab === "memory"}
          <MemoryTab />
        {:else if tab === "skills"}
          <SkillsTab />
        {:else if tab === "activity"}
          <ActivityTab />
        {:else if tab === "backup"}
          <BackupTab />
        {:else}
          <GeneralTab />
        {/if}
      </div>
    </div>
  </div>
</div>
