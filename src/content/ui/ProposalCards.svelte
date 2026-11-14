<script>
  import ProposalCard from "./ProposalCard.svelte";
  import { ui, openPanel } from "./ui-state.svelte.js";
  import { t } from "../../lib/i18n.svelte.js";

  const MAX_CARDS = 3;

  let shown = $derived(ui.pending.slice(0, MAX_CARDS));
  let extra = $derived(Math.max(0, ui.pending.length - MAX_CARDS));
</script>

<section class="dsm-v2-cards" aria-label={t("v2.cards.title")}>
  <div class="dsm-v2-cards-title">{t("v2.cards.title")}</div>
  {#each shown as proposal (proposal.pid)}
    <ProposalCard {proposal} />
  {/each}
  {#if extra > 0}
    <button type="button" class="dsm-v2-link dsm-v2-more" onclick={() => openPanel("memory")}>
      {t("v2.cards.more", { n: extra })}
    </button>
  {/if}
</section>
