import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

const { window } = new JSDOM("<!doctype html><body></body>", { url: "https://demo.invalid/" });
window.HTMLMediaElement.prototype.play = async () => {};
window.HTMLMediaElement.prototype.pause = () => {};
Object.assign(globalThis, {
  window, document: window.document, localStorage: window.localStorage,
  HTMLVideoElement: window.HTMLVideoElement, IS_REACT_ACT_ENVIRONMENT: true,
});
after(() => window.close());
const { createRoot } = await import("react-dom/client");
const entry = fileURLToPath(new URL("../src/components/LiquidImageViewer.tsx", import.meta.url));
const { outputFiles } = await build({
  entryPoints: [entry], bundle: true, write: false, platform: "node", packages: "external",
  define: { __DESKTOP__: "false" }, format: "cjs", jsx: "automatic",
});
const component = { exports: {} };
compileFunction(outputFiles[0].text, ["module", "exports", "require"], { filename: entry })(
  component, component.exports, createRequire(entry)
);

const photo = "data:image/png;base64," + "A".repeat(30_000);
const query = selector => document.querySelector(selector);
const items = () => [...document.querySelectorAll('[role="menuitem"]')];
const press = key => act(() => window.dispatchEvent(new window.KeyboardEvent("keydown", { key, cancelable: true })));
const rightClick = () => act(() =>
  query('[role="dialog"]').dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true })));

async function open(t, props) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  t.after(async () => {
    await act(() => root.unmount());
    host.remove();
  });
  await act(() => root.render(createElement(component.exports.LiquidImageViewer, props)));
}

test("right click offers photo and message actions, and closing the menu keeps the viewer open", async t => {
  let closed = 0;
  const replied = [];
  await open(t, {
    id: "m1", src: photo, onClose: () => closed++,
    messageActions: id => [{ id: "reply", label: "Responder", icon: null, onClick: () => replied.push(id) }],
  });
  await rightClick();
  const labels = items().map(item => item.textContent);
  for (const label of ["Copiar imagen", "Guardar como", "Responder", "Girar a la izquierda", "Voltear"]) {
    assert.ok(labels.includes(label), label);
  }
  await press("Escape");
  assert.equal(items().length, 0);
  assert.equal(closed, 0);
  await rightClick();
  await act(() => items().find(item => item.textContent === "Responder").click());
  assert.deepEqual(replied, ["m1"]);
  assert.equal(closed, 0);
  await press("Escape");
  assert.equal(closed, 1);
});

test("a video without its file is loaded, and its menu has video actions once ready", async t => {
  const asked = [];
  const album = [
    { id: "photo", kind: "image", src: photo },
    { id: "video", kind: "video", src: "data:image/jpeg;base64,AA==" },
    { id: "ready", kind: "video", src: "data:video/mp4;base64,AA==" },
  ];
  await open(t, { src: "", album, initialIndex: 0, onLoadMedia: async id => { asked.push(id); return null; }, onClose() {} });
  await press("ArrowRight");
  assert.deepEqual(asked, ["video"]);
  assert.match(document.body.textContent, /No se pudo cargar/);
  await press("ArrowRight");
  assert.ok(query("video"));
  await rightClick();
  const labels = items().map(item => item.textContent);
  for (const label of ["Velocidad: 1x", "Repetir", "Ventana flotante", "Guardar fotograma"]) {
    assert.ok(labels.includes(label), label);
  }
});
