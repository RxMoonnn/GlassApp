import assert from "node:assert/strict";
import { test } from "node:test";
import { applyPresence, endActivity } from "../src/utils/presence.ts";
import { isOwnChat } from "../src/utils/account.ts";
import { dataUrlSize, documentType, readTable } from "../src/utils/documents.ts";
import { toBars, WAVE_BARS } from "../src/utils/waveform.ts";

const jid = "1@s.whatsapp.net";
const send = (map, status, last_seen) => applyPresence(map, { chat_jid: jid, status, last_seen });

test("typing never makes someone look online", () => {
  let map = send({}, "typing");
  assert.equal(map[jid].status, "typing");
  assert.equal(send(map, "paused")[jid], undefined);
  assert.equal(endActivity(map, jid)[jid], undefined);

  map = send(send(send({}, "offline", 50), "typing"), "recording");
  assert.deepEqual(endActivity(map, jid)[jid], { chat_jid: jid, status: "offline", last_seen: 50 });
});

test("what WhatsApp says about being online is kept after typing", () => {
  assert.equal(send(send(send({}, "online"), "typing"), "paused")[jid].status, "online");
  const typing = send(send({}, "typing"), "online");
  assert.equal(typing[jid].status, "typing");
  assert.equal(endActivity(typing, jid)[jid].status, "online");
  assert.equal(send(typing, "offline")[jid].status, "offline");
});

test("only the chat with oneself counts as one's own", () => {
  assert.ok(isOwnChat("57300@s.whatsapp.net", "57300:12@s.whatsapp.net"));
  assert.ok(!isOwnChat("57301@s.whatsapp.net", "57300:12@s.whatsapp.net"));
  assert.ok(!isOwnChat("57300@g.us", "57300@s.whatsapp.net"));
  assert.ok(!isOwnChat(null, null));
});

test("documents are recognised by name first and by type second", () => {
  assert.equal(documentType("factura.PDF").kind, "pdf");
  assert.equal(documentType("factura", "application/pdf").kind, "pdf");
  assert.equal(documentType("foto", "image/png").ext, "PNG");
  assert.equal(documentType("a.docx").kind, "other");
  assert.equal(documentType(null, null).ext, "DOC");
  assert.equal(dataUrlSize(`data:text/plain;base64,${btoa("hola")}`), 4);
});

test("tables with quotes and other separators are read whole", () => {
  assert.deepEqual(readTable('a;b\r\n"x;1";"di ""hola"""\n', 10), [["a", "b"], ["x;1", 'di "hola"']]);
  assert.deepEqual(readTable("a,b\n1,\n2,3", 2), [["a", "b"], ["1", ""]]);
});

test("the waveform always fills the same number of bars", () => {
  for (const samples of [[], [5], [0, 50, 100], Array.from({ length: 1000 }, (_, i) => i)]) {
    const bars = toBars(samples);
    assert.equal(bars.length, WAVE_BARS);
    assert.ok(bars.every(v => v >= 0 && v <= 1));
  }
});
