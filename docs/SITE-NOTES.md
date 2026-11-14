# How chat.deepseek.com works (observed)

Everything here was read from the site's own frontend code on **2026-11-13**
(`fe-static.deepseek.com/chat/static/main.9eec11d937.js` and
`default-vendors.a63ee0213e.js`). It is DeepSeek's private web API, it is not
documented, and it can change without notice. When the extension stops working,
this file is the first thing to re-check.

Nothing here was exercised against a signed-in account. It is what the client
code does, not a recording of live traffic.

## Transport

- The site's HTTP client picks its adapter with `api: "auto"`, which resolves to
  **XMLHttpRequest** unless a request passes `fetchOptions` or a
  `ReadableStream` body. Chat requests pass neither, so completion, history and
  the rest go through XHR. A `fetch` adapter exists in the same client and could
  be switched on at any time, so both are hooked.
- XHR adapter, in order: `new XMLHttpRequest`, `open(method, url, true)`,
  `withCredentials`, `responseType = <option>`, `setRequestHeader` for each
  header, then listeners are added **before** `send`:
  `progress` (download progress), `loadend` (reads `xhr.response` as the final
  body), `readystatechange` (headers), `error`. Then `send(body)`.
- The body is a JSON **string**.
- Proof of work: the client asks `POST /api/v0/chat/create_pow_challenge` with
  `{target_path}` and sends the answer in a header. The challenge is tied to the
  target path, not to the request body, so editing the body does not invalidate
  it.

## Message endpoints and bodies

All are `POST` with a JSON body, and all answer with a server-sent-event stream.

| Kind | Path | Body |
|---|---|---|
| completion | `/api/v0/chat/completion` | `chat_session_id`, `parent_message_id` (**null on the first message of a conversation**), `model_type`, `prompt`, `ref_file_ids`, `thinking_enabled`, `search_enabled`, `source`, `action` (null by default), `preempt` |
| edit | `/api/v0/chat/edit_message` | `chat_session_id`, `message_id`, `ref_file_ids`, `prompt`, `search_enabled`, `thinking_enabled`, `action` |
| regenerate | `/api/v0/chat/regenerate` | `chat_session_id`, `child_message_id`, `search_enabled`, `thinking_enabled`, `user_options` |
| continue | `/api/v0/chat/continue` | `chat_session_id`, `message_id`, `fallback_to_resume` |
| resume | `/api/v0/chat/resume_stream` | `chat_session_id`, `message_id` |

Only `completion` and `edit` carry the user's text, in `prompt`.

Other endpoints seen: `/api/v0/chat/history_messages` (GET),
`/api/v0/chat/stop_stream`, `/api/v0/chat_session/create`,
`/api/v0/chat_session/fetch_page` (conversation list),
`/api/v0/chat_session/update_title`, `/api/v0/share/create`
(body `{chat_session_id, message_ids}`).

## The reply stream

The client reads `xhr.responseText` on every `progress` event and keeps a
character offset (`consumed`); it parses only `responseText.slice(consumed)`.

Server-sent events:

- Named events: `ready` (`{request_message_id, response_message_id, model_type?}`),
  `update_session` (`{updated_at}`), `title` (`{content}`), `finish`, `close`
  (`{click_behavior?}`), `hint`, `toast`, `update_parent_message`,
  `update_file`, `debug`.
- **Unnamed events** (a `data:` line with no `event:` line) are deltas. Each is a
  JSON object `{ "p"?: string, "o"?: "SET" | "APPEND" | "BATCH", "v": any }`.

Delta rules, exactly as the client implements them:

1. The parser is stateful. `o` defaults to the previous event's `o` (initially
   `"SET"`), and `p` defaults to the previous event's `p` (initially `""`).
2. `BATCH`: `v` is an array of delta objects. Each is parsed with a **fresh**
   parser (so `SET` and `""` again), and its path is prefixed with the batch's
   own path plus `/`.
3. Paths are `/`-separated and start with `response`. Numeric parts index
   arrays and may be negative (`-1` is the last element).
4. `SET` assigns. `APPEND` with an array value pushes the items (or splices at
   an index); `APPEND` with a string value concatenates onto an existing string.
5. The first delta has no path and carries the whole message:
   `{"v": {"response": { "message_id": …, "fragments": [ … ], … }}}`.

Message text lives in `response.fragments`, an array of
`{ "id", "type", "content", … }`. Fragment types:

- answer text: `RESPONSE`, `TEMPLATE_RESPONSE`
- reasoning: `THINK`
- tools and search: `SEARCH`, `TOOL_SEARCH`, `TOOL_OPEN`, `TOOL_FIND`,
  `READ_LINK`
- other: `FILE`, `TIP`, and `REQUEST` (the user's own text, in user messages)

Typical answer text therefore arrives as a fragment appended to
`response/fragments` (first chunk inside the fragment object), followed by
string appends to `response/fragments/-1/content`.

Example (illustrative, built from the rules above):

```
event: ready
data: {"request_message_id":1,"response_message_id":2}

data: {"v":{"response":{"message_id":2,"parent_id":1,"role":"ASSISTANT","fragments":[],"status":"WIP"}}}

data: {"p":"response/fragments","o":"APPEND","v":[{"id":1,"type":"RESPONSE","content":"Hel"}]}

data: {"p":"response/fragments/-1/content","v":"lo"}

data: {"v":" there"}

data: {"p":"response","o":"BATCH","v":[{"p":"status","v":"FINISHED"}]}

event: finish
data: {}

event: close
data: {"click_behavior":"none"}
```

## History

`GET /api/v0/chat/history_messages?chat_session_id=…&cache_version=…&cache_reset_at=…`
returns `data.biz_data = { chat_session, chat_messages, cache_control, cache_reset_at }`.

- `chat_session`: `id`, `title`, `title_type`, `updated_at`, `pinned`,
  `version`, `model_type`, `current_message_id`.
- `chat_messages[]`: `message_id`, `parent_id`, `role` (`USER` / `ASSISTANT`),
  `status`, `fragments[]` (text in `fragments[].content`), `inserted_at`,
  `thinking_enabled`, `search_enabled`, and more.
- **The client keeps its own cache of history.** With `cache_control: "MERGE"`
  the server sends only what changed and the client merges it into the cached
  copy. So text can reach the page from the cache without passing through the
  network. Anything cached while the extension was off shows up unfiltered,
  which is why a page-level fallback is still needed.

## Page structure

- Routes: `/a/:agentId` (new chat) and `/a/:agentId/s/:sessionId` (existing
  conversation), for example `/a/chat/s/<id>`.
- A message wrapper has the class `ds-message`. The user's bubble uses a hashed
  CSS-module class (currently `fbb737a4`), which is not stable.
- Assistant text is rendered from a markdown tree by a custom React renderer:
  paragraphs are `p.ds-markdown-paragraph`. **Raw HTML in the answer is shown
  as literal text** inside `span.ds-markdown-html`, so made-up tags are visible
  to the reader.
- A fenced code block renders as:

  ```html
  <div class="md-code-block md-code-block-dark|md-code-block-light">
    <div class="md-code-block-banner-wrap">
      <div class="md-code-block-banner [md-code-block-banner-lite]">
        <!-- chat uses a custom banner: the info string as text in a span, plus buttons -->
        <!-- default banner: <div class="md-code-block-infostring">INFO</div> -->
      </div>
    </div>
    <pre>…code…</pre>
  </div>
  ```

  The info string after the opening fence is shown as text inside the banner.
- The settings menu uses `.ds-dropdown-menu` and `.ds-dropdown-menu-option`.
