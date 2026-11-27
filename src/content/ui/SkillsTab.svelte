<script>
  import * as store from "../store.js";
  import { makeId } from "../../lib/utils/helpers.js";
  import { ui, toast } from "./ui-state.svelte.js";
  import { t } from "../../lib/i18n.svelte.js";

  // The context block is capped at 24000 characters and skills are dropped
  // largest-first to fit, so warn a little before that.
  const WARN_CHARS = 20000;
  const MAX_FILE_BYTES = 1024 * 1024;

  let fileInput = $state(null);

  // "" = closed, "+" = new skill from pasted text, otherwise the id being edited.
  let editing = $state("");
  let form = $state({ name: "", usage: "", content: "" });
  let formError = $state("");
  let confirmDelete = $state("");

  let url = $state("");
  let urlBusy = $state(false);
  let urlError = $state("");

  let activeChars = $derived(ui.skills.reduce((sum, s) => sum + (s.active ? String(s.content || "").length : 0), 0));

  async function write(fn) {
    try {
      await store.update("skills", fn);
      return true;
    } catch {
      toast(t("v2.common.saveFailed"));
      return false;
    }
  }

  function newSkill(name, content, usage = "") {
    return {
      id: makeId(),
      name: String(name || "").trim().slice(0, 120) || t("v2.skills.untitled"),
      usage: String(usage || "").trim().slice(0, 300),
      content: String(content || ""),
      active: true,
      updatedAt: Date.now(),
    };
  }

  async function onFiles(event) {
    const input = event.currentTarget;
    const files = [...(input.files || [])];
    const added = [];
    for (const file of files) {
      const lower = file.name.toLowerCase();
      if (!(lower.endsWith(".md") || lower.endsWith(".txt")) || file.size > MAX_FILE_BYTES) {
        toast(t("v2.skills.badFile", { name: file.name }));
        continue;
      }
      let text = "";
      try {
        text = await file.text();
      } catch {
        text = "";
      }
      if (!text.trim()) {
        toast(t("v2.skills.emptyFile", { name: file.name }));
        continue;
      }
      added.push(newSkill(file.name.replace(/\.(md|txt)$/i, ""), text));
    }
    input.value = "";
    if (!added.length) return;
    if (await write((skills) => [...skills, ...added])) {
      toast(t("v2.skills.added", { name: added.map((s) => s.name).join(", ") }));
    }
  }

  function startPaste() {
    form = { name: "", usage: "", content: "" };
    formError = "";
    editing = "+";
  }

  function startEdit(skill) {
    form = { name: skill.name, usage: skill.usage || "", content: skill.content };
    formError = "";
    editing = skill.id;
  }

  function closeEditor() {
    editing = "";
    formError = "";
  }

  async function submit() {
    const name = form.name.trim();
    if (!name || !form.content.trim()) {
      formError = t("v2.skills.needNameContent");
      return;
    }
    const id = editing;
    let ok;
    if (id === "+") {
      const skill = newSkill(name, form.content, form.usage);
      ok = await write((skills) => [...skills, skill]);
    } else {
      ok = await write((skills) =>
        skills.map((s) =>
          s.id === id ? { ...s, name: name.slice(0, 120), usage: form.usage.trim().slice(0, 300), content: form.content, updatedAt: Date.now() } : s
        )
      );
    }
    if (ok) {
      toast(t("v2.skills.saved", { name }));
      closeEditor();
    }
  }

  function setActive(id, active) {
    return write((skills) => skills.map((s) => (s.id === id ? { ...s, active, updatedAt: Date.now() } : s)));
  }

  async function remove(skill) {
    confirmDelete = "";
    if (await write((skills) => skills.filter((s) => s.id !== skill.id))) {
      toast(t("v2.skills.deleted", { name: skill.name }));
    }
  }

  function showUrlError(message) {
    urlError = message;
  }

  // The only network request of the extension: made by the background worker,
  // only when the user presses this button.
  async function importUrl() {
    const address = url.trim();
    urlError = "";
    if (!address) return showUrlError(t("skillList.urlEmpty"));
    try {
      const parsed = new URL(address);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("protocol");
    } catch {
      return showUrlError(t("skillList.urlInvalid"));
    }
    urlBusy = true;
    try {
      const response = await chrome.runtime.sendMessage({ type: "DSM_FETCH_SKILL_URL", url: address });
      if (!response || !response.success) {
        const code = response && response.code;
        if (code === "blocked") return showUrlError(t("v2.skills.urlBlocked"));
        if (code === "too-big") return showUrlError(t("v2.skills.urlTooBig"));
        if (code === "http") return showUrlError(t("v2.skills.urlNotFound", { status: response.status }));
        if (code === "empty") return showUrlError(t("skillList.urlEmptyContent"));
        return showUrlError(t("skillList.urlFetchFailed"));
      }
      const content = String(response.content || "").trim();
      if (!content) return showUrlError(t("skillList.urlEmptyContent"));
      const skill = newSkill(response.name || t("v2.skills.untitled"), content, address);
      if (await write((skills) => [...skills, skill])) {
        url = "";
        toast(t("skillList.urlImported", { name: skill.name }));
      }
    } catch {
      showUrlError(t("skillList.urlFetchFailed"));
    } finally {
      urlBusy = false;
    }
  }

  function size(skill) {
    return t("v2.skills.size", { n: String(skill.content || "").length.toLocaleString() });
  }
</script>

{#snippet editor()}
  <form class="dsm-inline-editor dsm-v2-form" onsubmit={(e) => { e.preventDefault(); submit(); }}>
    <label class="dsm-v2-field-label" for="dsm-v2-s-name">{t("v2.skills.name")}</label>
    <input id="dsm-v2-s-name" class="dsm-input" type="text" maxlength="120" bind:value={form.name} />
    <label class="dsm-v2-field-label" for="dsm-v2-s-usage">{t("v2.skills.usage")}</label>
    <input id="dsm-v2-s-usage" class="dsm-input" type="text" maxlength="300" bind:value={form.usage} />
    <label class="dsm-v2-field-label" for="dsm-v2-s-content">
      {t("v2.skills.content")} <span class="dsm-v2-note">{t("v2.skills.size", { n: form.content.length.toLocaleString() })}</span>
    </label>
    <textarea id="dsm-v2-s-content" class="dsm-input dsm-v2-textarea dsm-v2-textarea--tall" bind:value={form.content}></textarea>
    {#if formError}
      <p class="dsm-v2-error" role="alert">{formError}</p>
    {/if}
    <div class="dsm-v2-actions">
      <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" onclick={closeEditor}>{t("v2.common.cancel")}</button>
      <button type="submit" class="dsm-btn dsm-v2-btn-sm">{t("v2.common.save")}</button>
    </div>
  </form>
{/snippet}

<div class="dsm-v2-row-head">
  <h3 class="dsm-v2-h">{t("v2.skills.title")} ({ui.skills.length})</h3>
  <div class="dsm-v2-actions">
    <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" onclick={() => fileInput && fileInput.click()}>{t("v2.skills.upload")}</button>
    <button type="button" class="dsm-btn dsm-v2-btn-sm" onclick={startPaste}>{t("v2.skills.paste")}</button>
  </div>
</div>
<input class="dsm-v2-file" type="file" accept=".md,.txt,text/markdown,text/plain" multiple aria-label={t("v2.skills.upload")} bind:this={fileInput} onchange={onFiles} />

<p class="dsm-v2-note">{t("v2.skills.intro")}</p>

{#if activeChars > WARN_CHARS}
  <p class="dsm-v2-warning" role="status">{t("v2.skills.tooBig", { n: activeChars.toLocaleString() })}</p>
{/if}

<div class="dsm-v2-url">
  <label class="dsm-v2-field-label" for="dsm-v2-s-url">{t("skillList.urlLabel")}</label>
  <div class="dsm-v2-url-row">
    <input
      id="dsm-v2-s-url"
      class="dsm-input"
      type="url"
      placeholder={t("skillList.urlPlaceholder")}
      disabled={urlBusy}
      bind:value={url}
      onkeydown={(e) => { if (e.key === "Enter") importUrl(); }}
    />
    <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" disabled={urlBusy} onclick={importUrl}>
      {urlBusy ? t("skillList.urlFetching") : t("skillList.urlFetch")}
    </button>
  </div>
  {#if urlError}
    <p class="dsm-v2-error" role="alert">{urlError}</p>
  {/if}
</div>

{#if editing === "+"}
  {@render editor()}
{/if}

<div class="dsm-list">
  {#if ui.skills.length === 0}
    <p class="dsm-empty">{t("v2.skills.empty")}</p>
  {/if}
  {#each ui.skills as skill (skill.id)}
    {#if editing === skill.id}
      {@render editor()}
    {:else}
      <div class="dsm-v2-item" class:dsm-v2-item--off={!skill.active}>
        <div class="dsm-v2-item-main">
          <div class="dsm-v2-card-head">
            <span class="dsm-v2-name">{skill.name}</span>
            <span class="dsm-v2-chip">{size(skill)}</span>
          </div>
          {#if skill.usage}
            <div class="dsm-v2-note dsm-v2-clip">{skill.usage}</div>
          {/if}
        </div>
        <div class="dsm-v2-item-side">
          <label class="dsm-switch" title={t("v2.skills.active")}>
            <input type="checkbox" aria-label={t("v2.skills.activeFor", { name: skill.name })} checked={skill.active} onchange={(e) => setActive(skill.id, e.currentTarget.checked)} />
            <span class="dsm-switch-track"></span>
          </label>
          <div class="dsm-v2-item-buttons">
            {#if confirmDelete === skill.id}
              <button type="button" class="dsm-btn-danger dsm-v2-btn-sm" onclick={() => remove(skill)}>{t("v2.common.confirmDelete")}</button>
              <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" onclick={() => (confirmDelete = "")}>{t("v2.common.cancel")}</button>
            {:else}
              <button type="button" class="dsm-btn-outlined dsm-v2-btn-sm" onclick={() => startEdit(skill)}>{t("v2.common.edit")}</button>
              <button type="button" class="dsm-btn-danger dsm-v2-btn-sm" onclick={() => (confirmDelete = skill.id)}>{t("v2.common.delete")}</button>
            {/if}
          </div>
        </div>
      </div>
    {/if}
  {/each}
</div>
