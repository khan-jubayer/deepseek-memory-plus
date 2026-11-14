/**
 * A small imitation of the chat.deepseek.com client, close enough in the ways
 * that matter to the extension (see docs/SITE-NOTES.md):
 *
 *  - every request goes through XMLHttpRequest, with listeners added before
 *    send(), `responseText` read on each progress event from a kept offset,
 *    and the final body read from `xhr.response` on loadend;
 *  - the reply stream is parsed with the same delta rules;
 *  - the user's bubble shows what was typed (local state), not what was sent;
 *  - the DOM uses the same class names (ds-message, md-code-block, ...);
 *  - raw HTML in an answer is shown as literal text.
 */
(function () {
  "use strict";

  var $ = function (sel) {
    return document.querySelector(sel);
  };

  var state = {
    sessionId: null,
    /** @type {Array<{id: number|null, role: string, text: string, think: string, el: HTMLElement|null, blocks: any[]}>} */
    messages: [],
    busy: false,
    editingId: null,
    log: [],
  };

  // ── HTTP, in the same order of operations as the site's XHR adapter ──

  function http(options) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open(options.method, options.url, true);
      xhr.withCredentials = true;
      xhr.responseType = "";
      if (options.json !== undefined) xhr.setRequestHeader("content-type", "application/json");
      if (options.onProgress) {
        xhr.addEventListener("progress", function () {
          options.onProgress(xhr);
        });
      }
      xhr.addEventListener("loadend", function () {
        resolve({ status: xhr.status, body: xhr.response });
      });
      xhr.addEventListener("error", function () {
        reject(new Error("network error"));
      });
      // send() may throw (for example when the extension blocks a share).
      xhr.send(options.json !== undefined ? JSON.stringify(options.json) : null);
    });
  }

  function api(method, url, json) {
    return http({ method: method, url: url, json: json }).then(function (res) {
      var parsed = JSON.parse(res.body);
      if (!parsed || !parsed.data || parsed.data.biz_code !== 0) {
        throw new Error("api error: " + (parsed && parsed.data ? parsed.data.biz_msg : "bad response"));
      }
      return parsed.data.biz_data;
    });
  }

  // ── Stream parsing, mirroring the site's client ─────────────────────

  function createEventParser(onEvent) {
    var buffer = "";
    var eventName = "";
    var dataLines = [];
    return {
      feed: function (chunk) {
        buffer += chunk;
        var index;
        while ((index = buffer.indexOf("\n")) !== -1) {
          var line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (line.endsWith("\r")) line = line.slice(0, -1);
          if (line === "") {
            if (dataLines.length || eventName) onEvent({ event: eventName, data: dataLines.join("\n") });
            eventName = "";
            dataLines = [];
          } else if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).replace(/^ /, ""));
          }
        }
      },
    };
  }

  /** Stateful delta parser: op and path are inherited from the previous event. */
  function DeltaParser() {
    this.op = "SET";
    this.path = "";
  }
  DeltaParser.prototype.parse = function (e) {
    var op = (this.op = e.o != null ? e.o : this.op);
    var path = (this.path = e.p != null ? e.p : this.path);
    if (op !== "BATCH") return [{ path: path, op: op, value: e.v }];
    if (!Array.isArray(e.v)) throw new Error("expect batch op with v array");
    var inner = new DeltaParser();
    var out = [];
    e.v.forEach(function (item) {
      inner.parse(item).forEach(function (d) {
        d.path = (path ? path + "/" : "") + d.path;
        out.push(d);
      });
    });
    return out;
  };

  var isIndex = function (part) {
    return /^-?\d+$/.test(part);
  };

  /** Apply one delta to the message object. Paths start with "response". */
  function applyDelta(message, delta) {
    var parts = delta.path.split("/").filter(Boolean);
    if (parts[0] !== "response") throw new Error("path must start with response: " + delta.path);
    parts = parts.slice(1);
    var cur = message;
    for (var i = 0; i < parts.length - 1; i += 1) {
      cur = isIndex(parts[i]) ? cur.at(Number(parts[i])) : cur[parts[i]];
      if (cur === null || typeof cur !== "object") throw new Error("cannot resolve " + delta.path);
    }
    var last = parts[parts.length - 1];
    var value = delta.value;
    if (delta.op === "SET") {
      if (Array.isArray(cur) && isIndex(last)) {
        var n = Number(last);
        cur[n < 0 ? cur.length + n : n] = value;
      } else {
        cur[last] = value;
      }
    } else if (delta.op === "APPEND") {
      if (Array.isArray(value)) {
        if (isIndex(last) && Array.isArray(cur)) cur.splice.apply(cur, [Number(last), 0].concat(value));
        else cur[last].push.apply(cur[last], value);
      } else if (typeof value === "string") {
        if (typeof cur[last] !== "string") throw new Error("append to non-string at " + delta.path);
        cur[last] += value;
      } else {
        throw new Error("bad append value at " + delta.path);
      }
    }
  }

  function createStreamReader(handlers) {
    var consumed = 0;
    var deltaParser = new DeltaParser();
    var message = null;
    var events = createEventParser(function (evt) {
      if (!evt.event && evt.data) {
        var parsed = JSON.parse(evt.data);
        deltaParser.parse(parsed).forEach(function (delta) {
          if (!delta.path) {
            // The first delta has no path and carries the whole message.
            if (delta.value && delta.value.response) message = delta.value.response;
            // The older shape keeps text at response.content.
          } else if (message) {
            applyDelta(message, delta);
          }
        });
        handlers.onMessage(message);
        return;
      }
      if (evt.event === "ready") handlers.onReady(JSON.parse(evt.data));
      else if (evt.event === "title") handlers.onTitle(JSON.parse(evt.data).content);
      else if (evt.event === "close") handlers.onClose();
    });
    return {
      // Exactly like the site: only the part after the kept offset is parsed.
      parse: function (responseText) {
        var fresh = responseText.slice(consumed);
        consumed = responseText.length;
        events.feed(fresh);
      },
    };
  }

  function messageText(message) {
    if (!message) return { text: "", think: "" };
    if (Array.isArray(message.fragments)) {
      var text = [];
      var think = [];
      message.fragments.forEach(function (f) {
        if (f.type === "RESPONSE" || f.type === "TEMPLATE_RESPONSE" || f.type === "REQUEST") text.push(f.content || "");
        else if (f.type === "THINK") think.push(f.content || "");
      });
      return { text: text.join("\n"), think: think.join("\n") };
    }
    return { text: message.content || "", think: message.thinking_content || "" };
  }

  // ── Rendering ───────────────────────────────────────────────────────

  /** Split markdown-ish text into paragraph and code blocks. */
  function toBlocks(text) {
    var blocks = [];
    var lines = String(text || "").split("\n");
    var para = [];
    var code = null;
    var flushPara = function () {
      if (para.length) blocks.push({ type: "p", text: para.join("\n") });
      para = [];
    };
    lines.forEach(function (line) {
      var fence = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
      if (code) {
        if (fence && fence[1][0] === code.marker[0] && fence[1].length >= code.marker.length && !fence[2].trim()) {
          blocks.push({ type: "code", info: code.info, text: code.lines.join("\n") });
          code = null;
        } else {
          code.lines.push(line);
        }
        return;
      }
      if (fence) {
        flushPara();
        code = { marker: fence[1], info: fence[2].trim(), lines: [] };
        return;
      }
      if (line.trim() === "") flushPara();
      else para.push(line);
    });
    flushPara();
    // An unterminated fence is still shown as a code block while streaming.
    if (code) blocks.push({ type: "code", info: code.info, text: code.lines.join("\n") });
    return blocks;
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /** Paragraph children: raw HTML-like tags are shown literally, as on the real site. */
  function fillParagraph(p, text) {
    p.textContent = "";
    var re = /<\/?[A-Za-z][^<>]*>/g;
    var last = 0;
    var match;
    while ((match = re.exec(text)) !== null) {
      if (match.index > last) p.appendChild(document.createTextNode(text.slice(last, match.index)));
      p.appendChild(el("span", "ds-markdown-html", match[0]));
      last = match.index + match[0].length;
    }
    if (last < text.length) p.appendChild(document.createTextNode(text.slice(last)));
  }

  function buildBlock(block) {
    if (block.type === "p") {
      var p = el("p", "ds-markdown-paragraph");
      fillParagraph(p, block.text);
      return p;
    }
    var wrap = el("div", "md-code-block md-code-block-light");
    var bannerWrap = el("div", "md-code-block-banner-wrap");
    var banner = el("div", "md-code-block-banner md-code-block-banner-lite");
    var left = el("div", "_121d384");
    left.appendChild(el("span", "d813de27", block.info));
    var right = el("div", "d2a24f03");
    var button = el("button", "ds-button");
    button.type = "button";
    button.appendChild(el("span", "code-info-button-text", "Copy"));
    right.appendChild(button);
    banner.appendChild(left);
    banner.appendChild(right);
    bannerWrap.appendChild(banner);
    wrap.appendChild(bannerWrap);
    var pre = el("pre");
    pre.innerHTML = escapeHtml(block.text);
    wrap.appendChild(pre);
    return wrap;
  }

  function escapeHtml(text) {
    return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  /**
   * Update an assistant message in place. Existing elements are kept and only
   * their text changes when the block list has the same shape, which is what
   * React does on the real site.
   */
  function renderAssistant(msg) {
    var container = msg.el.querySelector(".ds-markdown");
    var blocks = toBlocks(msg.text);
    var same = msg.blocks.length <= blocks.length;
    for (var i = 0; same && i < msg.blocks.length; i += 1) {
      if (msg.blocks[i].type !== blocks[i].type || msg.blocks[i].info !== blocks[i].info) same = false;
    }
    if (!same) {
      container.textContent = "";
      msg.blocks = [];
    }
    blocks.forEach(function (block, index) {
      var prev = msg.blocks[index];
      if (!prev) {
        var node = buildBlock(block);
        container.appendChild(node);
        msg.blocks.push({ type: block.type, info: block.info, text: block.text, el: node });
        return;
      }
      if (prev.text === block.text) return;
      prev.text = block.text;
      if (block.type === "p") fillParagraph(prev.el, block.text);
      else prev.el.querySelector("pre").innerHTML = escapeHtml(block.text);
    });

    var think = msg.el.querySelector(".ds-think");
    if (msg.think) {
      if (!think) {
        think = el("div", "ds-think");
        msg.el.insertBefore(think, container);
      }
      if (think.textContent !== msg.think) think.textContent = msg.think;
    }
  }

  function addMessage(role, text, id) {
    var msg = { id: id === undefined ? null : id, role: role, text: text || "", think: "", el: null, blocks: [] };
    var wrapper = el("div", "ds-message " + (role === "USER" ? "is-user" : "is-assistant"));
    if (role === "USER") {
      // One text node, white-space: pre-wrap, hashed class name like the site.
      wrapper.appendChild(el("div", "fbb737a4", msg.text));
      var edit = el("button", "msg-action", "Edit");
      edit.type = "button";
      edit.addEventListener("click", function () {
        startEdit(msg);
      });
      wrapper.appendChild(edit);
    } else {
      wrapper.appendChild(el("div", "ds-markdown"));
      var regen = el("button", "msg-action", "Regenerate");
      regen.type = "button";
      regen.addEventListener("click", function () {
        regenerate(msg);
      });
      wrapper.appendChild(regen);
    }
    msg.el = wrapper;
    $("#messages").appendChild(wrapper);
    state.messages.push(msg);
    if (role !== "USER") renderAssistant(msg);
    wrapper.scrollIntoView({ block: "end" });
    return msg;
  }

  function clearMessages() {
    state.messages = [];
    $("#messages").textContent = "";
  }

  function setStatus(text) {
    state.log.push(text);
    $("#debug-status").textContent = state.log.slice(-8).join("\n");
  }

  // ── Conversation actions ────────────────────────────────────────────

  function lastMessageId() {
    for (var i = state.messages.length - 1; i >= 0; i -= 1) {
      if (state.messages[i].id !== null) return state.messages[i].id;
    }
    return null;
  }

  function ensureSession() {
    if (state.sessionId) return Promise.resolve(state.sessionId);
    return api("POST", "/api/v0/chat_session/create", {}).then(function (session) {
      state.sessionId = session.id;
      history.pushState(null, "", "/a/chat/s/" + session.id);
      return session.id;
    });
  }

  /** Run one streaming request and feed the assistant bubble as it arrives. */
  function runStream(url, json, userMsg, assistantMsg) {
    var reader = createStreamReader({
      onReady: function (ids) {
        if (userMsg) userMsg.id = ids.request_message_id;
        assistantMsg.id = ids.response_message_id;
      },
      onMessage: function (message) {
        var t = messageText(message);
        assistantMsg.text = t.text;
        assistantMsg.think = t.think;
        renderAssistant(assistantMsg);
      },
      onTitle: function (title) {
        $("#chat-title").textContent = title;
      },
      onClose: function () {},
    });
    state.busy = true;
    return http({
      method: "POST",
      url: url,
      json: json,
      onProgress: function (xhr) {
        reader.parse(xhr.responseText);
      },
    })
      .then(function (res) {
        // Like the site, make sure nothing is left unparsed at the end.
        if (typeof res.body === "string") reader.parse(res.body);
        setStatus("stream finished (" + res.status + ")");
      })
      .catch(function (error) {
        setStatus("stream failed: " + error.message);
      })
      .then(function () {
        state.busy = false;
        refreshDebug();
        refreshSessions();
      });
  }

  function send(text) {
    var typed = String(text || "");
    if (!typed.trim() || state.busy) return Promise.resolve();
    if (state.editingId !== null) return sendEdit(typed);
    return ensureSession().then(function (sessionId) {
      var parent = lastMessageId();
      var userMsg = addMessage("USER", typed);
      var assistantMsg = addMessage("ASSISTANT", "");
      return runStream(
        "/api/v0/chat/completion",
        {
          chat_session_id: sessionId,
          parent_message_id: parent,
          model_type: "default",
          prompt: typed,
          ref_file_ids: [],
          thinking_enabled: $("#opt-think").checked,
          search_enabled: $("#opt-search").checked,
          source: null,
          action: null,
          preempt: false,
        },
        userMsg,
        assistantMsg,
      );
    });
  }

  function startEdit(msg) {
    if (msg.id === null || state.busy) return;
    state.editingId = msg.id;
    // The editor is filled with the message text the client holds.
    $("#chat-input").value = msg.text;
    $("#edit-id").textContent = String(msg.id);
    $("#edit-hint").hidden = false;
    $("#chat-input").focus();
  }

  function cancelEdit() {
    state.editingId = null;
    $("#edit-hint").hidden = true;
  }

  function sendEdit(typed) {
    var id = state.editingId;
    cancelEdit();
    var index = state.messages.findIndex(function (m) {
      return m.id === id;
    });
    if (index === -1) return Promise.resolve();
    // Drop the edited message and everything after it, then re-add locally.
    state.messages.slice(index).forEach(function (m) {
      m.el.remove();
    });
    state.messages = state.messages.slice(0, index);
    var userMsg = addMessage("USER", typed);
    var assistantMsg = addMessage("ASSISTANT", "");
    return runStream(
      "/api/v0/chat/edit_message",
      {
        chat_session_id: state.sessionId,
        message_id: id,
        ref_file_ids: [],
        prompt: typed,
        search_enabled: $("#opt-search").checked,
        thinking_enabled: $("#opt-think").checked,
        action: null,
      },
      userMsg,
      assistantMsg,
    );
  }

  function regenerate(msg) {
    if (state.busy || msg.id === null) return Promise.resolve();
    var last = state.messages[state.messages.length - 1];
    if (last !== msg) return Promise.resolve();
    msg.text = "";
    msg.think = "";
    msg.blocks = [];
    msg.el.querySelector(".ds-markdown").textContent = "";
    return runStream(
      "/api/v0/chat/regenerate",
      {
        chat_session_id: state.sessionId,
        child_message_id: msg.id,
        search_enabled: false,
        thinking_enabled: false,
        user_options: null,
      },
      null,
      msg,
    );
  }

  function loadHistory(sessionId, raw) {
    var url = (raw ? "/__debug/raw_history" : "/api/v0/chat/history_messages") + "?chat_session_id=" + encodeURIComponent(sessionId);
    return api("GET", url)
      .then(function (data) {
        clearMessages();
        state.sessionId = data.chat_session.id;
        $("#chat-title").textContent = data.chat_session.title || "Untitled";
        data.chat_messages.forEach(function (m) {
          var t = messageText(m);
          var msg = addMessage(m.role === "USER" ? "USER" : "ASSISTANT", t.text, m.message_id);
          if (m.role !== "USER") {
            msg.think = t.think;
            renderAssistant(msg);
          }
        });
        setStatus((raw ? "raw history" : "history") + " loaded: " + data.chat_messages.length + " messages");
      })
      .catch(function (error) {
        setStatus("history failed: " + error.message);
      });
  }

  function newChat() {
    state.sessionId = null;
    cancelEdit();
    clearMessages();
    $("#chat-title").textContent = "New chat";
    history.pushState(null, "", "/a/chat");
  }

  function refreshSessions() {
    return api("GET", "/api/v0/chat_session/fetch_page?count=50")
      .then(function (data) {
        var list = $("#session-list");
        list.textContent = "";
        data.chat_sessions.forEach(function (s) {
          var item = el("button", "session-item", s.title || "Untitled");
          item.type = "button";
          item.title = s.id;
          item.addEventListener("click", function () {
            history.pushState(null, "", "/a/chat/s/" + s.id);
            loadHistory(s.id, false);
          });
          list.appendChild(item);
        });
      })
      .catch(function () {});
  }

  function refreshDebug() {
    // A plain fetch to a path the extension does not hook.
    return fetch("/__debug/state")
      .then(function (r) {
        return r.json();
      })
      .then(function (data) {
        var prompts = data.received.filter(function (r) {
          return typeof r.body.prompt === "string";
        });
        var last = prompts[prompts.length - 1];
        $("#debug-received").textContent = last ? last.path + "\n\n" + last.body.prompt : "(nothing yet)";
      })
      .catch(function () {});
  }

  function share() {
    if (!state.sessionId) return Promise.resolve();
    var ids = state.messages
      .map(function (m) {
        return m.id;
      })
      .filter(function (id) {
        return id !== null;
      });
    return api("POST", "/api/v0/share/create", { chat_session_id: state.sessionId, message_ids: ids })
      .then(function (data) {
        setStatus("share created: " + data.share_id);
      })
      .catch(function (error) {
        setStatus("share failed: " + error.message);
      });
  }

  // ── Account menu, same class names as the site's dropdown ──────────

  function toggleUserMenu() {
    var existing = document.querySelector(".ds-dropdown-menu");
    if (existing) {
      existing.remove();
      return;
    }
    var menu = el("div", "ds-dropdown-menu");
    ["Settings", "Download mobile App", "Log out"].forEach(function (label) {
      var option = el("div", "ds-dropdown-menu-option ds-dropdown-menu-option--none");
      option.setAttribute("role", "menuitem");
      option.appendChild(el("div", "ds-dropdown-menu-option__icon", "•"));
      option.appendChild(el("div", "ds-dropdown-menu-option__label", label));
      menu.appendChild(option);
    });
    document.body.appendChild(menu);
  }

  document.body.addEventListener("click", function (event) {
    var menu = document.querySelector(".ds-dropdown-menu");
    if (menu && !menu.contains(event.target) && event.target !== $("#user-menu-button")) menu.remove();
  });

  // ── Wiring ──────────────────────────────────────────────────────────

  $("#composer").addEventListener("submit", function (event) {
    event.preventDefault();
    var input = $("#chat-input");
    var text = input.value;
    input.value = "";
    send(text);
  });
  $("#chat-input").addEventListener("keydown", function (event) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      $("#composer").requestSubmit();
    }
  });
  $("#new-chat").addEventListener("click", newChat);
  $("#share").addEventListener("click", share);
  $("#edit-cancel").addEventListener("click", cancelEdit);
  $("#user-menu-button").addEventListener("click", toggleUserMenu);
  $("#load-raw").addEventListener("click", function () {
    if (state.sessionId) loadHistory(state.sessionId, true);
  });
  window.addEventListener("popstate", boot);

  function boot() {
    var match = location.pathname.match(/^\/a\/[^/]+\/s\/([^/?#]+)/);
    refreshSessions();
    refreshDebug();
    if (match) return loadHistory(match[1], false);
    state.sessionId = null;
    clearMessages();
    return Promise.resolve();
  }

  // For scripted checks from the test driver.
  window.__harness = {
    state: state,
    send: send,
    newChat: newChat,
    loadHistory: loadHistory,
    regenerate: regenerate,
    startEdit: startEdit,
    share: share,
    refreshDebug: refreshDebug,
    whenIdle: function () {
      return new Promise(function (resolve) {
        (function wait() {
          if (!state.busy) resolve();
          else setTimeout(wait, 20);
        })();
      });
    },
  };

  boot();
})();
