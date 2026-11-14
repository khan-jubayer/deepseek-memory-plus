<script>
  import { ui, dismissToast } from "./ui-state.svelte.js";

  function run(item) {
    dismissToast(item.id);
    if (typeof item.action === "function") item.action();
  }
</script>

<div id="dsm-toast-stack" class="dsm-v2-toasts" role="status" aria-live="polite">
  {#each ui.toasts as item (item.id)}
    <div class="dsm-toast dsm-v2-toast">
      <span class="dsm-v2-toast-text">{item.message}</span>
      {#if item.action}
        <button type="button" class="dsm-v2-link" onclick={() => run(item)}>{item.actionLabel}</button>
      {/if}
    </div>
  {/each}
</div>
