import { test } from "node:test";
import assert from "node:assert/strict";
import { SITE_NOTES_DATE, classifyUrl, isStreamKind, sessionIdFromPath } from "../src/core/site.js";

const BASE = "https://chat.deepseek.com/a/chat/s/abc";

test("SITE_NOTES_DATE is the date of the observation", () => {
  assert.equal(SITE_NOTES_DATE, "2026-11-13");
});

test("classifyUrl maps every endpoint in SITE-NOTES", () => {
  assert.equal(classifyUrl("/api/v0/chat/completion", BASE), "completion");
  assert.equal(classifyUrl("/api/v0/chat/edit_message", BASE), "edit");
  assert.equal(classifyUrl("/api/v0/chat/regenerate", BASE), "regenerate");
  assert.equal(classifyUrl("/api/v0/chat/continue", BASE), "continue");
  assert.equal(classifyUrl("/api/v0/chat/resume_stream", BASE), "resume");
  assert.equal(classifyUrl("/api/v0/chat/history_messages", BASE), "history");
  assert.equal(classifyUrl("/api/v0/share/create", BASE), "share");
});

test("classifyUrl accepts absolute URLs, query strings, fragments and URL objects", () => {
  assert.equal(classifyUrl("https://chat.deepseek.com/api/v0/chat/completion", BASE), "completion");
  assert.equal(
    classifyUrl("/api/v0/chat/history_messages?chat_session_id=1&cache_version=2", BASE),
    "history",
  );
  assert.equal(classifyUrl("/api/v0/chat/completion#x", BASE), "completion");
  assert.equal(classifyUrl(new URL("https://chat.deepseek.com/api/v0/share/create"), new URL(BASE)), "share");
  assert.equal(classifyUrl("../../../api/v0/chat/regenerate", BASE), "regenerate");
});

test("classifyUrl works without a base and on other hosts such as the harness", () => {
  assert.equal(classifyUrl("/api/v0/chat/completion"), "completion");
  assert.equal(classifyUrl("https://chat.deepseek.com/api/v0/chat/continue"), "continue");
  assert.equal(classifyUrl("/api/v0/chat/completion", "http://localhost:8787/a/chat"), "completion");
  assert.equal(classifyUrl("http://localhost:8787/api/v0/chat/edit_message", "http://localhost:8787/"), "edit");
});

test("classifyUrl returns null for other paths", () => {
  for (const path of [
    "/api/v0/chat/stop_stream",
    "/api/v0/chat/create_pow_challenge",
    "/api/v0/chat_session/create",
    "/api/v0/chat_session/fetch_page?count=50",
    "/api/v0/chat_session/update_title",
    "/api/v0/chat/completion/extra",
    "/api/v0/chat/completions",
    "/api/v1/chat/completion",
    "/x/api/v0/chat/completion",
    "/__debug/state",
    "/",
  ]) {
    assert.equal(classifyUrl(path, BASE), null, path);
  }
});

test("classifyUrl returns null for other origins", () => {
  assert.equal(classifyUrl("https://evil.example/api/v0/chat/completion", BASE), null);
  assert.equal(classifyUrl("http://chat.deepseek.com/api/v0/chat/completion", BASE), null);
  assert.equal(classifyUrl("//evil.example/api/v0/chat/completion", BASE), null);
  assert.equal(classifyUrl("https://api.deepseek.com/api/v0/chat/completion"), null);
});

test("classifyUrl never throws", () => {
  for (const bad of [null, undefined, "", 42, {}, [], "http://", "http://[bad", Symbol.iterator]) {
    assert.equal(classifyUrl(bad, BASE), null);
  }
  assert.equal(classifyUrl("/api/v0/chat/completion", "not a url"), null);
  assert.equal(classifyUrl("/api/v0/chat/completion", {}), null);
});

test("isStreamKind is true for the five reply-stream kinds only", () => {
  for (const kind of ["completion", "edit", "regenerate", "continue", "resume"]) assert.ok(isStreamKind(kind), kind);
  for (const kind of ["history", "share", "", null, undefined, "COMPLETION", 1]) assert.ok(!isStreamKind(kind));
});

test("sessionIdFromPath reads the conversation id from the route", () => {
  assert.equal(sessionIdFromPath("/a/chat/s/abc-123"), "abc-123");
  assert.equal(sessionIdFromPath("/a/other-agent/s/9f8e/"), "9f8e");
  assert.equal(sessionIdFromPath("/a/chat/s/abc?x=1"), "abc");
  assert.equal(sessionIdFromPath("/a/chat/s/a%20b"), "a b");
  assert.equal(sessionIdFromPath("/a/chat/s/%E0%A4%A"), "%E0%A4%A");
});

test("sessionIdFromPath returns null elsewhere", () => {
  for (const path of ["/a/chat", "/a/chat/", "/a/chat/s/", "/", "", "/s/abc", "/x/a/chat/s/abc", null, undefined, 5]) {
    assert.equal(sessionIdFromPath(path), null, String(path));
  }
});

test("carriesOutsideText: web search or attached files", async () => {
  const { carriesOutsideText } = await import("../src/core/site.js");
  assert.equal(carriesOutsideText(JSON.stringify({ prompt: "hi", search_enabled: true })), true);
  assert.equal(carriesOutsideText(JSON.stringify({ prompt: "hi", ref_file_ids: ["f1"] })), true);
  assert.equal(carriesOutsideText(JSON.stringify({ prompt: "hi", search_enabled: false, ref_file_ids: [] })), false);
  assert.equal(carriesOutsideText(JSON.stringify({ prompt: "hi" })), false);
  // Only real switches count, not look-alikes.
  assert.equal(carriesOutsideText(JSON.stringify({ search_enabled: "true", ref_file_ids: "f1" })), false);
});

test("carriesOutsideText never throws on bad input", async () => {
  const { carriesOutsideText } = await import("../src/core/site.js");
  for (const bad of [undefined, null, "", "not json", "[]", "null", "42", {}, 7]) {
    assert.equal(carriesOutsideText(bad), false);
  }
});
