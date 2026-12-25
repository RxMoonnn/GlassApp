import test from "node:test";
import assert from "node:assert/strict";
import { applyPrefill, metaJid, selectWorkspace, webLink } from "../src/utils/account.ts";

function storage() {
  const data = new Map();
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  };
}

test("a different account loses access to private cache and keeps theme", () => {
  const db = storage();
  selectWorkspace(db, "123:4@s.whatsapp.net");
  for (const key of ["selfPhoto", "recentEmojis", "savedFiles", "theme"]) db.setItem("glassapp." + key, "value");
  selectWorkspace(db, "123:5@s.whatsapp.net");
  assert.equal(db.getItem("glassapp.selfPhoto"), "value");
  selectWorkspace(db, "456@s.whatsapp.net");
  for (const key of ["selfPhoto", "recentEmojis", "savedFiles"]) assert.equal(db.getItem("glassapp." + key), null);
  assert.equal(db.getItem("glassapp.theme"), "value");
});

test("erasing the workspace also clears a legacy cache", () => {
  const db = storage();
  db.setItem("glassapp.savedFiles", "private");
  selectWorkspace(db, null);
  assert.equal(db.getItem("glassapp.savedFiles"), null);
});

test("Meta AI prefill cannot overwrite a different chat", () => {
  const request = { jid: metaJid, text: "question" };
  assert.equal(applyPrefill(request, "other", "draft"), "draft");
  assert.equal(applyPrefill(request, metaJid, "draft"), "draft\nquestion");
  assert.equal(applyPrefill(request, metaJid, ""), "question");
});

test("link previews only navigate to web URLs without credentials", () => {
  assert.equal(webLink("https://example.org/test"), "https://example.org/test");
  for (const link of ["file:///test", "data:text/plain,hi", "javascript:void(0)", "https://a@b.test", "invalid"]) {
    assert.equal(webLink(link), null);
  }
});
