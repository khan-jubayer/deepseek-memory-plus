<script>
  import { ui } from "./ui-state.svelte.js";
  import { t } from "../../lib/i18n.svelte.js";

  const KINDS = ["completion", "edit"];
  const REASONS = ["ok", "nothing-new", "memory-off", "chat-off", "empty-prompt", "search-on", "unrecognised-format", "not-a-prompt-request"];

  // Stable ids for the log entries, so an opened "exactly what was added"
  // stays open when a new entry arrives.
  const ids = new WeakMap();
  let seq = 0;
  function idOf(entry) {
    if (!ids.has(entry)) ids.set(entry, ++seq);
    return ids.get(entry);
  }

  function time(at) {
    try {
      return new Date(at).toLocaleTimeString();
    } catch {
      return "";
    }
  }

  function kindName(kind) {
    return KINDS.includes(kind) ? t(`v2.activity.kind.${kind}`) : String(kind || "");
  }

  function what(entry) {
    if (entry.action === "injected") return entry.full ? t("v2.activity.addedFull") : t("v2.activity.addedMore");
    if (REASONS.includes(entry.reason)) return t(`v2.activity.reason.${entry.reason}`);
    return t("v2.activity.nothing");
  }
</script>

<div class="dsm-v2-health dsm-v2-health--{ui.health.level}" role="status">
  <span class="dsm-v2-dot dsm-v2-dot--{ui.health.level}" aria-hidden="true"></span>
  <span>{ui.health.message}</span>
</div>

<p class="dsm-v2-note">{t("v2.activity.intro")}</p>

<div class="dsm-list">
  {#if ui.activity.length === 0}
    <p class="dsm-empty">{t("v2.activity.empty")}</p>
  {/if}
  {#each ui.activity as entry (idOf(entry))}
    <div class="dsm-v2-item dsm-v2-item--column">
      <div class="dsm-v2-card-head">
        <span class="dsm-v2-chip" class:dsm-v2-chip--accent={entry.action === "injected"} class:dsm-v2-chip--warn={entry.reason === "unrecognised-format"}>
          {kindName(entry.kind)}
        </span>
        <span class="dsm-v2-name">{what(entry)}</span>
        <span class="dsm-v2-note dsm-v2-push">{time(entry.at)}</span>
      </div>
      {#if entry.action === "injected"}
        <div class="dsm-v2-note">{t("v2.activity.chars", { added: entry.addedChars, typed: entry.promptChars })}</div>
        {#if entry.memoryKeys && entry.memoryKeys.length}
          <div class="dsm-v2-note">{t("v2.activity.memories", { n: entry.memoryKeys.length })}: <span class="dsm-v2-key">{entry.memoryKeys.join(", ")}</span></div>
        {/if}
        {#if entry.skillNames && entry.skillNames.length}
          <div class="dsm-v2-note">{t("v2.activity.skills", { n: entry.skillNames.length })}: {entry.skillNames.join(", ")}</div>
        {/if}
      {/if}
      {#each entry.notes || [] as note}
        <div class="dsm-v2-note">{note}</div>
      {/each}
      {#if entry.addedText}
        <details class="dsm-v2-details">
          <summary>{t("v2.activity.exact")}</summary>
          <pre class="dsm-v2-pre">{entry.addedText}</pre>
        </details>
      {/if}
    </div>
  {/each}
</div>
