import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement, StrictMode } from "react";

// Give React and the real FileReader a DOM without opening a browser or accessing WhatsApp.
const dom = new JSDOM("<!doctype html><body></body>", {
  url: "https://demo.invalid/",
  pretendToBeVisual: true,
});
const { window } = dom;
window.matchMedia = () => ({ matches: true });
Object.assign(globalThis, {
  window,
  document: window.document,
  File: window.File,
  FileReader: window.FileReader,
  IS_REACT_ACT_ENVIRONMENT: true,
});
after(() => window.close());
const { createRoot } = await import("react-dom/client");

const entry = fileURLToPath(new URL("../src/components/UploadModal.tsx", import.meta.url));
const { outputFiles } = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  packages: "external",
  platform: "node",
  format: "cjs",
  jsx: "automatic",
});
const component = { exports: {} };
compileFunction(outputFiles[0].text, ["module", "exports", "require"], { filename: entry })(
  component, component.exports, createRequire(entry)
);
const { UploadModal } = component.exports;

function files() {
  return [
    new window.File(["one"], "informe.pdf", { type: "application/pdf" }),
    new window.File(["two"], "datos.zip", { type: "application/zip" }),
  ];
}

async function mount(t, { initialFiles = [], failOnce } = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const calls = [];
  let closed = 0;
  t.after(async () => {
    await act(() => root.unmount());
    host.remove();
  });
  await act(() => root.render(createElement(StrictMode, null, createElement(UploadModal, {
    open: true,
    glassStyle: "regular",
    chatName: "Chat de prueba",
    initialFiles,
    onClose: () => { closed++; },
    onUploadFile: async (name, mime, base64, caption) => {
      calls.push({ name, mime, base64, caption });
      if (name === failOnce) {
        failOnce = undefined;
        throw new Error("Fallo simulado de red");
      }
      return { id: String(calls.length), file_name: name };
    },
  }))));
  const button = label => [...host.querySelectorAll("button")].find(el =>
    el.textContent.trim().startsWith(label) && !el.disabled
  );
  async function click(label) {
    const target = button(label);
    assert.ok(target, "Botón no disponible: " + label);
    await act(() => target.click());
  }
  return { host, calls, click, button, closed: () => closed };
}

async function until(predicate, description) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, description);
    await act(async () => { await delay(10); });
  }
}

test("file picker accepts multiple files and waits for explicit confirmation", async t => {
  const ui = await mount(t);
  const input = ui.host.querySelector('input[type="file"]');
  assert.ok(input?.multiple);
  Object.defineProperty(input, "files", { value: files() });
  await act(() => { input.dispatchEvent(new window.Event("change", { bubbles: true })); });
  assert.equal(ui.calls.length, 0);
  await ui.click("Enviar 2 archivos");
  await until(ui.closed, "El lote completo debe cerrar el modal");
  assert.deepEqual(ui.calls.map(({ name, mime, base64 }) => [name, mime, base64]), [
    ["informe.pdf", "application/pdf", "b25l"],
    ["datos.zip", "application/zip", "dHdv"],
  ]);
});

test("drop on the modal captures both documents without bubbling to the chat", async t => {
  const ui = await mount(t);
  const zone = ui.host.querySelector(".u432-dz");
  assert.ok(zone);
  const drop = new window.Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(drop, "dataTransfer", { value: { types: ["Files"], files: files() } });
  let bubbled = false;
  const parentDrop = () => { bubbled = true; };
  document.body.addEventListener("drop", parentDrop);
  t.after(() => document.body.removeEventListener("drop", parentDrop));
  await act(() => { zone.dispatchEvent(drop); });
  assert.ok(drop.defaultPrevented);
  assert.equal(bubbled, false);
  assert.equal(ui.calls.length, 0);
  await ui.click("Enviar 2 archivos");
  await until(ui.closed, "No terminó el envío del lote arrastrado");
  assert.deepEqual(ui.calls.map(c => c.name), ["informe.pdf", "datos.zip"]);
});

test("retry after a partial failure sends only the failed attachment", async t => {
  const ui = await mount(t, { initialFiles: files(), failOnce: "datos.zip" });
  assert.equal(ui.calls.length, 0);
  await ui.click("Enviar 2 archivos");
  await until(() => ui.button("Reintentar"), "Falta el control para reintentar el archivo fallido");
  assert.equal(ui.closed(), 0);
  assert.deepEqual(ui.calls.map(c => c.name), ["informe.pdf", "datos.zip"]);
  await ui.click("Reintentar");
  await until(ui.closed, "No terminó el reintento");
  assert.deepEqual(ui.calls.map(c => c.name), ["informe.pdf", "datos.zip", "datos.zip"]);
  assert.equal(ui.closed(), 1);
});

test("empty and oversized files are skipped while a valid file still sends", async t => {
  const empty = new window.File([], "vacío.txt");
  const large = new window.File(["placeholder"], "grande.zip");
  // Test the byte limit without allocating a large buffer.
  Object.defineProperty(large, "size", { value: 25 * 1024 * 1024 + 1 });
  const ui = await mount(t, { initialFiles: [empty, files()[0], large] });
  assert.match(ui.host.textContent, /Archivo vacío/);
  assert.match(ui.host.textContent, /Supera los 25 MiB/);
  await ui.click("Enviar 1 archivo");
  await until(() => ui.host.querySelector('[role="status"]').textContent.includes("1 de 3"),
    "El documento válido no se envió");
  assert.deepEqual(ui.calls.map(c => c.name), ["informe.pdf"]);
  assert.equal(ui.closed(), 0);
  assert.equal(ui.button("Reintentar"), undefined);
});

test("removing one item and adding another retains the remaining selection", async t => {
  const ui = await mount(t, { initialFiles: files() });
  await act(() => ui.host.querySelector('[aria-label="Quitar informe.pdf"]').click());
  assert.equal(ui.host.querySelectorAll("li").length, 1);
  const input = ui.host.querySelector('input[type="file"]');
  Object.defineProperty(input, "files", { value: [new window.File(["x"], "nuevo.bin")] });
  await act(() => { input.dispatchEvent(new window.Event("change", { bubbles: true })); });
  await ui.click("Enviar 2 archivos");
  await until(ui.closed, "No terminó el envío tras modificar la lista");
  assert.deepEqual(ui.calls.map(c => c.name), ["datos.zip", "nuevo.bin"]);
  assert.equal(ui.calls[1].mime, "application/octet-stream");
});

test("pasting files into the caption appends all attachments without sending", async t => {
  const ui = await mount(t, { initialFiles: [new window.File(["test"], "notas.txt")] });
  const paste = new window.Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", { value: { files: files() } });
  await act(() => { ui.host.querySelector('input[type="text"]').dispatchEvent(paste); });
  assert.ok(paste.defaultPrevented);
  assert.equal(ui.calls.length, 0);
  await ui.click("Enviar 3 archivos");
  await until(ui.closed, "No se completó el envío de los archivos pegados");
  assert.deepEqual(ui.calls.map(c => c.name), ["notas.txt", "informe.pdf", "datos.zip"]);
});

test("double click sends a single batch and applies the caption only once", async t => {
  const ui = await mount(t, { initialFiles: files() });
  const caption = ui.host.querySelector('input[type="text"]');
  const { set } = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
  await act(() => {
    set.call(caption, "  Documentos  ");
    caption.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  const submit = ui.button("Enviar 2 archivos");
  await act(() => {
    submit.click();
    submit.click();
  });
  await until(ui.closed, "El doble clic dejó pendiente el lote");
  assert.deepEqual(ui.calls.map(c => [c.name, c.caption]), [
    ["informe.pdf", "Documentos"],
    ["datos.zip", undefined],
  ]);
  assert.equal(ui.closed(), 1);
});
