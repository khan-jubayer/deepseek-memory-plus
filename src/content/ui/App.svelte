<script>
  import { onMount } from "svelte";
  import Panel from "./Panel.svelte";
  import Pill from "./Pill.svelte";
  import ProposalCards from "./ProposalCards.svelte";
  import ToastStack from "./ToastStack.svelte";
  import { ui, startSync } from "./ui-state.svelte.js";

  const TABS = ["general", "memory", "skills", "activity", "backup"];

  let panelOpen = $state(false);
  let panelTab = $state("general");

  let showCards = $derived(ui.settings.saveMode !== "off" && ui.pending.length > 0 && !panelOpen);
  let position = $derived(
    ["bottom-right", "bottom-left", "top-right"].includes(ui.settings.pillPosition) ? ui.settings.pillPosition : "bottom-right"
  );

  function onOpen(event) {
    const tab = event && event.detail && typeof event.detail === "object" ? event.detail.tab : null;
    if (TABS.includes(tab)) panelTab = tab;
    panelOpen = true;
  }

  onMount(() => {
    const stop = startSync();
    window.addEventListener("dsm:open", onOpen);
    return () => {
      window.removeEventListener("dsm:open", onOpen);
      stop();
    };
  });
</script>

{#if panelOpen}
  <Panel bind:tab={panelTab} onclose={() => (panelOpen = false)} />
{/if}

{#if showCards || ui.settings.showPill}
  <div class="dsm-v2-dock dsm-v2-dock--{position}">
    {#if showCards}
      <ProposalCards />
    {/if}
    {#if ui.settings.showPill}
      <Pill {position} />
    {/if}
  </div>
{/if}

<ToastStack />
