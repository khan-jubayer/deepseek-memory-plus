<script>
  import { ui, saveSettings } from "./ui-state.svelte.js";
  import { t, i18n, availableLocaleCodes } from "../../lib/i18n.svelte.js";

  const SAVE_MODES = ["ask", "auto", "off"];
  const BUDGETS = ["small", "medium", "large", "all"];
  const POSITIONS = ["bottom-right", "bottom-left", "top-right"];

  let version = "";
  try {
    version = chrome.runtime.getManifest().version || "";
  } catch {
    version = "";
  }

  function setReminder(event) {
    const n = Math.round(Number(event.currentTarget.value));
    const value = Number.isFinite(n) ? Math.min(100, Math.max(1, n)) : 8;
    event.currentTarget.value = String(value);
    saveSettings({ reminderEvery: value });
  }
</script>

<div class="dsm-v2-health dsm-v2-health--{ui.health.level}" role="status">
  <span class="dsm-v2-dot dsm-v2-dot--{ui.health.level}" aria-hidden="true"></span>
  <span>{ui.health.message}</span>
</div>

<div class="dsm-settings-container">
  <div class="dsm-toggle-row">
    <div class="dsm-toggle-info">
      <span class="dsm-toggle-label">{t("v2.general.enabled")}</span>
      <span class="dsm-toggle-hint">{t("v2.general.enabledHint")}</span>
    </div>
    <label class="dsm-switch">
      <input type="checkbox" aria-label={t("v2.general.enabled")} checked={ui.settings.enabled} onchange={(e) => saveSettings({ enabled: e.currentTarget.checked })} />
      <span class="dsm-switch-track"></span>
    </label>
  </div>

  <div class="dsm-toggle-row">
    <div class="dsm-toggle-info">
      <label class="dsm-toggle-label" for="dsm-v2-save-mode">{t("v2.general.saveMode")}</label>
      <span class="dsm-toggle-hint">{t(`v2.general.saveModeHint.${SAVE_MODES.includes(ui.settings.saveMode) ? ui.settings.saveMode : "ask"}`)}</span>
    </div>
    <select id="dsm-v2-save-mode" class="dsm-v2-select" value={ui.settings.saveMode} onchange={(e) => saveSettings({ saveMode: e.currentTarget.value })}>
      {#each SAVE_MODES as mode}
        <option value={mode}>{t(`v2.general.saveModeName.${mode}`)}</option>
      {/each}
    </select>
  </div>

  <div class="dsm-toggle-row">
    <div class="dsm-toggle-info">
      <label class="dsm-toggle-label" for="dsm-v2-budget">{t("v2.general.budget")}</label>
      <span class="dsm-toggle-hint">{t(`v2.general.budgetHint.${BUDGETS.includes(ui.settings.budget) ? ui.settings.budget : "medium"}`)}</span>
    </div>
    <select id="dsm-v2-budget" class="dsm-v2-select" value={ui.settings.budget} onchange={(e) => saveSettings({ budget: e.currentTarget.value })}>
      {#each BUDGETS as budget}
        <option value={budget}>{t(`v2.general.budgetName.${budget}`)}</option>
      {/each}
    </select>
  </div>

  <div class="dsm-toggle-row">
    <div class="dsm-toggle-info">
      <span class="dsm-toggle-label">{t("v2.general.skipWhenSearch")}</span>
      <span class="dsm-toggle-hint">{t("v2.general.skipWhenSearchHint")}</span>
    </div>
    <label class="dsm-switch">
      <input type="checkbox" aria-label={t("v2.general.skipWhenSearch")} checked={ui.settings.skipWhenSearch} onchange={(e) => saveSettings({ skipWhenSearch: e.currentTarget.checked })} />
      <span class="dsm-switch-track"></span>
    </label>
  </div>

  <div class="dsm-toggle-row">
    <div class="dsm-toggle-info">
      <span class="dsm-toggle-label">{t("v2.general.shareGuard")}</span>
      <span class="dsm-toggle-hint">{t("v2.general.shareGuardHint")}</span>
    </div>
    <label class="dsm-switch">
      <input type="checkbox" aria-label={t("v2.general.shareGuard")} checked={ui.settings.shareGuard} onchange={(e) => saveSettings({ shareGuard: e.currentTarget.checked })} />
      <span class="dsm-switch-track"></span>
    </label>
  </div>

  <div class="dsm-toggle-row">
    <div class="dsm-toggle-info">
      <label class="dsm-toggle-label" for="dsm-v2-reminder">{t("v2.general.reminderEvery")}</label>
      <span class="dsm-toggle-hint">{t("v2.general.reminderEveryHint")}</span>
    </div>
    <input id="dsm-v2-reminder" class="dsm-v2-number" type="number" min="1" max="100" step="1" value={ui.settings.reminderEvery} onchange={setReminder} />
  </div>

  <div class="dsm-toggle-row">
    <div class="dsm-toggle-info">
      <span class="dsm-toggle-label">{t("v2.general.showPill")}</span>
      <span class="dsm-toggle-hint">{t("v2.general.showPillHint")}</span>
    </div>
    <label class="dsm-switch">
      <input type="checkbox" aria-label={t("v2.general.showPill")} checked={ui.settings.showPill} onchange={(e) => saveSettings({ showPill: e.currentTarget.checked })} />
      <span class="dsm-switch-track"></span>
    </label>
  </div>

  {#if ui.settings.showPill}
    <div class="dsm-toggle-row">
      <div class="dsm-toggle-info">
        <label class="dsm-toggle-label" for="dsm-v2-pill-position">{t("v2.general.pillPosition")}</label>
      </div>
      <select id="dsm-v2-pill-position" class="dsm-v2-select" value={ui.settings.pillPosition} onchange={(e) => saveSettings({ pillPosition: e.currentTarget.value })}>
        {#each POSITIONS as position}
          <option value={position}>{t(`v2.general.position.${position}`)}</option>
        {/each}
      </select>
    </div>
  {/if}

  <div class="dsm-toggle-row">
    <div class="dsm-toggle-info">
      <span class="dsm-toggle-label">{t("settings.syncLocale")}</span>
    </div>
    <label class="dsm-switch">
      <input type="checkbox" aria-label={t("settings.syncLocale")} checked={ui.settings.syncLocale} onchange={(e) => saveSettings({ syncLocale: e.currentTarget.checked })} />
      <span class="dsm-switch-track"></span>
    </label>
  </div>

  {#if !ui.settings.syncLocale}
    <div class="dsm-toggle-row">
      <div class="dsm-toggle-info">
        <label class="dsm-toggle-label" for="dsm-v2-locale">{t("settings.selectLanguage")}</label>
      </div>
      <select id="dsm-v2-locale" class="dsm-v2-select" value={ui.settings.locale} onchange={(e) => saveSettings({ locale: e.currentTarget.value })}>
        {#each availableLocaleCodes as code}
          <option value={code}>{i18n.getNativeName(code)}</option>
        {/each}
      </select>
    </div>
  {/if}
</div>

<p class="dsm-v2-note dsm-v2-footer">
  {t("v2.general.version", { version: version || "?" })} · {t("v2.general.shortcut")}
</p>
