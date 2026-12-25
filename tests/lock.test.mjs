import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileFunction, constants } from "node:vm";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

const { window } = new JSDOM("<!doctype html><body></body>", { url: "https://demo.invalid/", pretendToBeVisual: true });
Object.assign(globalThis, {
  window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true, localStorage: window.localStorage,
  CustomEvent: window.CustomEvent, Event: window.Event, HTMLElement: window.HTMLElement,
});
after(() => window.close());
const { createRoot } = await import("react-dom/client");
const root = fileURLToPath(new URL("..", import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `export { Gate } from "./src/components/Gate";
      export { PasswordSettings } from "./src/components/PasswordSettings";
      export { UpdateNotice } from "./src/components/UpdateNotice";
      export { isLocked } from "./src/utils/lock";`,
    resolveDir: root, loader: "ts",
  },
  bundle: true, write: false, packages: "external", define: { __DESKTOP__: "false" },
  platform: "node", format: "cjs", jsx: "automatic",
});
const component = { exports: {} };
compileFunction(outputFiles[0].text, ["module", "exports", "require"], {
  importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
})(component, component.exports, createRequire(import.meta.url));
const { Gate, PasswordSettings, UpdateNotice, isLocked } = component.exports;

const query = selector => document.querySelector(selector);
const button = text => [...document.querySelectorAll("button")].find(b => b.textContent === text);
const type = (label, value) => act(async () => {
  const input = query(`input[aria-label="${label}"]`);
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
});
const click = text => act(async () => button(text).click());
async function show(t, element) {
  const host = document.body.appendChild(document.createElement("div"));
  const view = createRoot(host);
  t.after(async () => { await act(async () => view.unmount()); host.remove(); });
  await act(async () => view.render(element));
}

test("the password covers the app and only the right one opens it", async t => {
  await show(t, createElement(Gate, null, createElement(PasswordSettings)));
  assert.equal(isLocked(), false);
  await click("Crear");
  await type("Contraseña nueva", "corta");
  await type("Repite la contraseña nueva", "corta");
  await click("Guardar");
  assert.match(query('[role="alert"]').textContent, /6 caracteres/);
  await type("Contraseña nueva", "ejemplo-1");
  await type("Repite la contraseña nueva", "ejemplo-2");
  await click("Guardar");
  assert.match(query('[role="alert"]').textContent, /no coinciden/);
  await type("Repite la contraseña nueva", "ejemplo-1");
  await click("Guardar");

  await act(async () => window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "l", ctrlKey: true, cancelable: true })));
  assert.equal(isLocked(), true);
  assert.ok(query(".lock-screen"));
  await type("Contraseña", "otra-cosa");
  await click("Desbloquear");
  assert.equal(isLocked(), true);
  assert.match(query(".lock-error").textContent, /no es correcta/);
  await type("Contraseña", "ejemplo-1");
  await click("Desbloquear");
  assert.equal(isLocked(), false);
  assert.equal(query(".lock-screen"), null);
});

test("a new version is announced once and can be put off", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  window.setTimeout = globalThis.setTimeout;
  window.setInterval = globalThis.setInterval;
  window.clearTimeout = globalThis.clearTimeout;
  window.clearInterval = globalThis.clearInterval;
  window.glassappDemoUpdate = { state: "newer", latest: "9.9.9", url: "https://demo.invalid/v9.9.9" };
  await show(t, createElement(UpdateNotice));
  assert.equal(query(".update-notice"), null);
  await act(async () => t.mock.timers.tick(8000));
  assert.match(query(".update-notice").textContent, /9\.9\.9/);
  assert.equal(query(".update-notice a").href, "https://demo.invalid/v9.9.9");
  await click("Ahora no");
  assert.equal(query(".update-notice"), null);
  await act(async () => t.mock.timers.tick(12 * 60 * 60_000));
  assert.equal(query(".update-notice"), null);
});
