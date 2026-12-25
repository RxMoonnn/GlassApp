import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileFunction, constants } from "node:vm";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

const { window } = new JSDOM("<!doctype html><body></body>", { url: "https://demo.invalid/", pretendToBeVisual: true });
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
window.HTMLElement.prototype.scrollIntoView = () => {};
window.HTMLElement.prototype.scrollTo = () => {};
window.HTMLMediaElement.prototype.pause = () => {};
window.HTMLMediaElement.prototype.load = () => {};
Object.assign(globalThis, {
  localStorage: window.localStorage, CustomEvent: window.CustomEvent,
  File: window.File, FileReader: window.FileReader, HTMLElement: window.HTMLElement,
  HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement,
  CSS: { escape: value => value },
  IntersectionObserver: class { observe() {} disconnect() {} },
  requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
});
after(() => window.close());
const { createRoot } = await import("react-dom/client");
const entry = fileURLToPath(new URL("../src/App.tsx", import.meta.url));
const { outputFiles } = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  packages: "external",
  define: { __DESKTOP__: "false" },
  platform: "node",
  format: "cjs",
  jsx: "automatic",
});
const component = { exports: {} };

compileFunction(outputFiles[0].text, ["module", "exports", "require"], {
  filename: entry, importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
})(
  component, component.exports, createRequire(entry)
);

const query = selector => document.querySelector(selector);
const dialog = () => query('[role="dialog"][aria-label="Adjuntar archivos"]');
const chat = name => [...document.querySelectorAll("button.sidebar-row-spring")].find(row => row.textContent.includes(name));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function renderApp(t) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  await act(async () => { root.render(createElement(component.exports.App)); });
  // On a busy computer the first chat takes a moment to open.
  for (let i = 0; i < 100 && !query("main textarea"); i += 1) await act(() => wait(20));
}
async function attach(target, eventType = "drop") {
  const files = [new File(["1"], "uno.pdf", { type: "application/pdf" }), new File(["2"], "dos.zip")];
  const event = new window.Event(eventType, { bubbles: true, cancelable: true });
  Object.defineProperty(event, eventType === "drop" ? "dataTransfer" : "clipboardData", { value: { files, types: ["Files"] } });
  await act(async () => { target.dispatchEvent(event); });
  assert.ok(event.defaultPrevented);
  assert.match(dialog().textContent, /uno.pdf/);
  assert.match(dialog().textContent, /dos.zip/);
}

test("chat drop and paste stage both files without sending", async t => {
  await renderApp(t);
  for (const type of ["drop", "paste"]) {
    await attach(query("main textarea"), type);
    assert.match(dialog().textContent, /Enviar 2 archivos/);
    await act(async () => dialog().querySelector('[aria-label="Cerrar"]').click());
    assert.equal(dialog(), null);
    assert.ok(!query("main").textContent.includes("uno.pdf"));
  }
});

test("sidebar drop switches recipient and sends the entire batch only to that chat", async t => {
  await renderApp(t);
  await attach(chat("Carlos Vega"));
  assert.match(dialog().textContent, /Para Carlos Vega/);
  const send = [...dialog().querySelectorAll("button")].find(b => b.textContent === "Enviar 2 archivos");
  await act(async () => { send.click(); await wait(650); });
  assert.equal(dialog(), null);
  assert.match(query("main").textContent, /uno.pdf/);
  assert.match(query("main").textContent, /dos.zip/);
  await act(async () => chat("Sofía Mendoza").click());
  assert.ok(!query("main").textContent.includes("dos.zip"));
});

test("the Chats icon leaves Archivados, and someone typing gets a bubble", async t => {
  await renderApp(t);
  const click = target => act(async () => target.click());
  await click([...document.querySelectorAll("button")].find(b => b.textContent.startsWith("Archivados")));
  assert.equal(chat("Carlos"), undefined);
  await click(query('.nav-rail-item[aria-label="Chats"]'));
  assert.ok(chat("Carlos"));

  const presence = status => act(async () =>
    window.glassappDemo.onPresence({ chat_jid: "34600111222@s.whatsapp.net", status }));
  await presence("typing");
  assert.ok(query(".typing-bubble"));
  await presence("paused");
  assert.equal(query(".typing-bubble"), null);
  assert.ok(!query(".chat-head").textContent.includes("En línea"));
});

test("the small call window answers and rejects only the call that is ringing", async t => {
  await renderApp(t);
  const ring = id => act(async () => window.glassappDemo.onCallIncoming({
    call_id: id, peer_jid: "34600111222@s.whatsapp.net", peer_name: "Ana", peer_avatar_url: null, is_video: false,
  }));
  const answer = (call_id, accept) => act(async () => window.glassappDemo.onCallAnswer({ call_id, accept }));
  const overlay = () => query('[role="dialog"][aria-label="Llamada con Ana"]');
  await ring("uno");
  await answer("otra", true);
  assert.match(overlay().textContent, /Llamada entrante/);
  await answer("uno", true);
  // Answered there, it goes on there until GlassApp is asked for it.
  assert.equal(overlay(), null);
  await act(async () => window.glassappDemo.onCallAction("open"));
  assert.match(overlay().textContent, /Conectando/);
  await act(async () => window.glassappDemo.onCallEnded({ call_id: "uno" }));
  await ring("dos");
  await answer("dos", false);
  assert.equal(overlay(), null);
});

test("a call leaves the chats usable, and a second one does not replace it", async t => {
  await renderApp(t);
  const ring = (call_id, peer_name) => act(async () => window.glassappDemo.onCallIncoming({
    call_id, peer_jid: "34600111222@s.whatsapp.net", peer_name, peer_avatar_url: null, is_video: false,
  }));
  const card = () => query('[role="dialog"][aria-label="Llamada con Ana"]');
  const button = label => card().querySelector(`[aria-label="${label}"]`);
  await ring("uno", "Ana");
  await act(async () => button("Contestar llamada").click());
  await act(async () => window.glassappDemo.onCallState({ call_id: "uno", state: "connected" }));
  assert.match(card().textContent, /00:00/);
  assert.equal(card().getAttribute("aria-modal"), null);
  assert.equal(button("Silenciar altavoz"), null);

  await act(async () => button("Silenciar micrófono").click());
  assert.match(card().textContent, /Tu micrófono está en silencio/);
  await act(async () => window.glassappDemo.onCallAction("mute"));
  assert.doesNotMatch(card().textContent, /en silencio/);

  await act(async () => window.glassappDemo.onCallVideo({ call_id: "uno", state: "request" }));
  assert.match(card().textContent, /Quiere pasar a videollamada/);
  await act(async () => window.glassappDemo.onCallVideo({ call_id: "uno", state: "cancelled" }));
  assert.doesNotMatch(card().textContent, /Quiere pasar/);

  await ring("dos", "Luis");
  assert.ok(card());
  await act(async () => button("Sacar a una ventana aparte").click());
  assert.equal(card(), null);
  await act(async () => window.glassappDemo.onCallAction("open"));
  assert.ok(card());
  await act(async () => window.glassappDemo.onCallEnded({ call_id: "uno" }));
  assert.equal(card(), null);
});

test("a second call can be rejected, or answered after hanging up the first", async t => {
  await renderApp(t);
  const demo = window.glassappDemo;
  const ring = (call_id, peer_name) => act(async () => demo.onCallIncoming({
    call_id, peer_jid: `${call_id}@s.whatsapp.net`, peer_name, peer_avatar_url: null, is_video: false,
  }));
  const card = name => query(`[role="dialog"][aria-label="Llamada con ${name}"]`);
  const other = () => query('[role="alertdialog"]');
  const press = async (root, text) => act(async () => {
    [...root.querySelectorAll("button")].find(b => b.textContent.trim() === text).click();
    await wait(20);
  });
  await ring("1", "Ana");
  await press(card("Ana"), "Contestar");
  await act(async () => demo.onCallState({ call_id: "1", state: "connected" }));

  await ring("2", "Luis");
  assert.match(other().textContent, /Luis te está llamando/);
  await press(other(), "Rechazar");
  assert.equal(other(), null);
  assert.ok(card("Ana"));

  await ring("3", "Eva");
  await act(async () => demo.onCallEnded({ call_id: "3" }));
  assert.equal(other(), null);
  assert.ok(card("Ana"));

  await ring("4", "Luis");
  await press(other(), "Colgar y contestar");
  assert.equal(card("Ana"), null);
  assert.match(card("Luis").textContent, /Conectando/);
  // The end of the first call arrives later and must not close the second.
  await act(async () => demo.onCallEnded({ call_id: "1" }));
  assert.ok(card("Luis"));

  // From the small window, and when the first call ends by itself.
  await ring("5", "Eva");
  await act(async () => { demo.onCallAction("swap"); await wait(20); });
  assert.match(card("Eva").textContent, /Conectando/);
  await ring("6", "Ana");
  await act(async () => demo.onCallEnded({ call_id: "5" }));
  assert.match(card("Ana").textContent, /Llamada entrante/);
});

test("a draft survives changing tabs and stays isolated from other chats", async t => {
  await renderApp(t);
  const input = query("main textarea");
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(input, "borrador");
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(async () => query('[aria-label="Ajustes"]').click());
  await act(async () => query('[aria-label="Chats"]').click());
  assert.equal(query("main textarea").value, "borrador");
  await act(async () => chat("Carlos Vega").click());
  assert.equal(query("main textarea").value, "");
});

async function search(queryText) {
  await act(async () => query('[aria-label="Búsqueda global"]').click());
  const input = query('input[placeholder^="Buscar chats o mensajes"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, queryText);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(async () => { await wait(300); });
  return [...document.querySelectorAll("button")].find(button => button.textContent.includes(queryText));
}

test("global message search scrolls to the selected hit in another conversation", async t => {
  await renderApp(t);
  await act(async () => chat("Carlos Vega").click());
  const hit = await search("Prism Dock");
  assert.ok(hit);
  const seen = [];
  t.mock.method(window.HTMLElement.prototype, "scrollIntoView", function () { seen.push(this.dataset.msgId); });
  await act(async () => hit.click());
  await act(async () => { await wait(300); });
  assert.ok(seen.includes("m-1"));
});

test("global channel search opens a read-only feed", async t => {
  await renderApp(t);
  const hit = await search("GlassApp Novedades");
  assert.ok(hit);
  await act(async () => hit.click());
  assert.match(query("main").textContent, /GlassApp Novedades/);
  assert.equal(query("main textarea"), null);
  assert.equal(query('main [aria-label="Adjuntar archivo"]'), null);
});

test("a chat opens ready to write, and typing elsewhere goes to the message", async t => {
  await renderApp(t);
  const box = () => query('textarea[aria-label^="Mensaje para"]');
  await act(async () => chat("Carlos").click());
  await act(async () => wait(40));
  assert.match(box().getAttribute("aria-label"), /Carlos/);
  assert.equal(document.activeElement, box());

  const press = (target, key) => act(async () =>
    target.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true })));
  box().blur();
  await press(document.body, "h");
  assert.equal(document.activeElement, box());
  // A space on a button presses the button.
  chat("Carlos").focus();
  await press(chat("Carlos"), " ");
  assert.equal(document.activeElement, chat("Carlos"));
});

test("asking Meta AI about a picture opens its chat with the picture attached", async t => {
  // Files here are those of the test browser, which Node cannot turn into links.
  t.mock.method(URL, "createObjectURL", () => "blob:foto");
  t.mock.method(URL, "revokeObjectURL", () => {});
  await renderApp(t);
  await act(async () => chat("Carlos").click());
  await act(async () => window.glassappDemo.onMessage({
    id: "foto", chat_jid: "34655998877@s.whatsapp.net", sender_jid: "34655998877@s.whatsapp.net", sender_name: "Carlos",
    from_me: false, timestamp: Math.floor(Date.now() / 1000), kind: "image", text: null,
    media_data_url: "data:image/png;base64," + "AAAA".repeat(5000), starred: false,
  }));
  const row = query('[data-msg-id="foto"]');
  assert.ok(row);
  const bubble = row.querySelector("img").parentElement;
  await act(async () => bubble.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
  const ask = [...document.querySelectorAll("button")].find(b => b.textContent.includes("Meta AI"));
  await act(async () => ask.click());
  await act(async () => wait(40));
  assert.match(dialog().textContent, /Meta AI/);
  assert.match(dialog().textContent, /imagen\.png/);
});

test("the ring around a picture opens that person's statuses", async t => {
  await renderApp(t);
  const ring = name => chat(name).querySelector("[data-status]");
  assert.equal(ring("Sofía").dataset.status, "new");
  assert.equal(ring("Carlos").dataset.status, "seen");
  await act(async () => ring("Carlos").click());
  assert.match(query("main").textContent, /Atardecer increíble/);
});

test("the list shows how far my last message got", async t => {
  await renderApp(t);
  assert.ok(chat("Carlos").querySelector('[aria-label="Leído"]'));
  assert.doesNotMatch(chat("Carlos").textContent, /Tú:/);
  assert.equal(chat("Sofía").querySelector('[aria-label="Leído"], [aria-label="Enviado"]'), null);
});

test("Meta AI has no call buttons", async t => {
  await renderApp(t);
  await act(async () => window.glassappDemo.onChatUpdated({
    jid: "13135550002@s.whatsapp.net", name: "Meta AI", last_message: "Hola", timestamp: Math.floor(Date.now() / 1000),
    unread: 0, is_group: false, avatar_hue: 200,
  }));
  await act(async () => chat("Carlos").click());
  assert.ok(query('main [aria-label="Llamar"]'));
  await act(async () => chat("Meta AI").click());
  assert.equal(query('main [aria-label="Llamar"], main [aria-label="Videollamada"]'), null);
  assert.match(query("main").textContent, /Asistente de IA de Meta/);
});
