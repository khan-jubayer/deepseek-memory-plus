/**
 * Stand-in for the parts of the chrome.* extension API that the content script
 * uses, so the built content.js can run on the mock site as a plain script.
 * Storage is kept in localStorage under one key.
 */
(function () {
  "use strict";
  if (window.chrome && window.chrome.storage && window.chrome.runtime && window.chrome.runtime.id) return;

  var STORE_KEY = "dsm-harness-store";
  var listeners = [];

  function readAll() {
    try {
      return JSON.parse(localStorage.getItem(STORE_KEY) || "{}") || {};
    } catch (e) {
      return {};
    }
  }

  function writeAll(all) {
    localStorage.setItem(STORE_KEY, JSON.stringify(all));
  }

  function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  }

  function pick(all, keys) {
    if (keys === null || keys === undefined) return clone(all);
    var out = {};
    if (typeof keys === "string") keys = [keys];
    if (Array.isArray(keys)) {
      keys.forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(all, k)) out[k] = clone(all[k]);
      });
      return out;
    }
    // Object form: keys with default values.
    Object.keys(keys).forEach(function (k) {
      out[k] = Object.prototype.hasOwnProperty.call(all, k) ? clone(all[k]) : keys[k];
    });
    return out;
  }

  function notify(changes) {
    if (!Object.keys(changes).length) return;
    // The real API delivers onChanged asynchronously, to every context.
    setTimeout(function () {
      listeners.slice().forEach(function (fn) {
        try {
          fn(changes, "local");
        } catch (e) {
          /* a listener error must not stop the others */
        }
      });
    }, 0);
  }

  function finish(callback, value) {
    if (typeof callback === "function") {
      callback(value);
      return undefined;
    }
    return Promise.resolve(value);
  }

  var local = {
    get: function (keys, callback) {
      if (typeof keys === "function") {
        callback = keys;
        keys = null;
      }
      return finish(callback, pick(readAll(), keys));
    },
    set: function (items, callback) {
      var all = readAll();
      var changes = {};
      Object.keys(items || {}).forEach(function (k) {
        var next = clone(items[k]);
        if (JSON.stringify(all[k]) !== JSON.stringify(next)) {
          changes[k] = { oldValue: clone(all[k]), newValue: next };
        }
        all[k] = next;
      });
      writeAll(all);
      notify(changes);
      return finish(callback, undefined);
    },
    remove: function (keys, callback) {
      var all = readAll();
      var changes = {};
      (Array.isArray(keys) ? keys : [keys]).forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(all, k)) {
          changes[k] = { oldValue: clone(all[k]) };
          delete all[k];
        }
      });
      writeAll(all);
      notify(changes);
      return finish(callback, undefined);
    },
    clear: function (callback) {
      var all = readAll();
      var changes = {};
      Object.keys(all).forEach(function (k) {
        changes[k] = { oldValue: clone(all[k]) };
      });
      writeAll({});
      notify(changes);
      return finish(callback, undefined);
    },
    getBytesInUse: function (keys, callback) {
      return finish(callback, JSON.stringify(pick(readAll(), keys)).length);
    },
  };

  window.chrome = {
    runtime: {
      id: "dsm-harness",
      lastError: undefined,
      getURL: function (path) {
        return "/ext/" + String(path || "").replace(/^\/+/, "");
      },
      getManifest: function () {
        return { version: "harness", name: "DeepSeek Memory (harness)" };
      },
      onMessage: { addListener: function () {}, removeListener: function () {} },
      sendMessage: function (message, callback) {
        var reply = { success: false, error: "Not available on the mock site." };
        return finish(callback, reply);
      },
    },
    storage: {
      local: local,
      onChanged: {
        addListener: function (fn) {
          if (typeof fn === "function") listeners.push(fn);
        },
        removeListener: function (fn) {
          listeners = listeners.filter(function (x) {
            return x !== fn;
          });
        },
      },
    },
  };

  // Handy for tests: wipe the extension's stored data.
  window.__harnessStore = {
    key: STORE_KEY,
    read: readAll,
    clear: function () {
      localStorage.removeItem(STORE_KEY);
    },
  };
})();
