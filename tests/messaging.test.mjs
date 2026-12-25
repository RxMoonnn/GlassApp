import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Supply Vite's browser flag and resolve the extensionless TypeScript import.
// The demo uses only an in-memory workspace, with no native IPC or linked account.
globalThis.__DESKTOP__ = false;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === "./demo" ? "./demo.ts" : specifier, context);
  },
});
const api = await import("../src/api.ts");
hooks.deregister();
assert.equal(api.isTauriEnv(), false);

test("simultaneous sends remain independently editable, searchable and pageable", async (t) => {
  t.mock.method(Date, "now", () => 1800000000000);
  const { jid } = await api.openOrCreateDirectChat("1001@s.whatsapp.net", "Demo one");
  const first = await api.sendMessage(jid, "first");
  const second = await api.sendMessage(jid, "second", first.id);
  assert.equal(second.quoted_text, "first");
  const files = await Promise.all(["one", "two", "three"].map(name =>
    api.sendFileMessage(jid, name + ".txt", "text/plain", "YQ==")
  ));
  const voice = await Promise.all([1, 2].map(duration =>
    api.sendVoiceNote(jid, "audio/webm", "YQ==", duration)
  ));
  const sent = [first, second, ...files, ...voice];
  assert.equal(new Set(sent.map(m => m.id)).size, sent.length);
  await api.editMessage(jid, first.id, "edited");
  assert.deepEqual((await api.getMessages(jid)).slice(0, 2).map(m => m.text), ["edited", "second"]);
  const before = await api.getMessages(jid, 3, voice[0].timestamp, voice[0].id);
  assert.deepEqual(before.map(m => m.file_name), ["one.txt", "two.txt", "three.txt"]);
  await api.revokeMessage(jid, files[0].id, false);
  assert.deepEqual((await api.getMessages(jid)).filter(m => m.file_name).map(m => m.file_name),
    ["two.txt", "three.txt"]);
});

test("search includes filenames behind captions and excludes revoked documents", async () => {
  const { jid } = await api.openOrCreateDirectChat("1002@s.whatsapp.net", "Demo two");
  const doc = await api.sendFileMessage(jid, "budget_100%.pdf", "application/pdf", "YQ==", "private caption");
  const query = " BUDGET_100% ";
  assert.deepEqual((await api.searchMessages(query)).map(m => m.id), [doc.id]);
  await api.revokeMessage(jid, doc.id, true);
  assert.deepEqual(await api.searchMessages(query), []);
  assert.deepEqual(await api.searchMessages("private caption"), []);
});
