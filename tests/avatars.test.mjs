import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../src/utils/avatars.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node", define: { __DESKTOP__: "false" },
  external: ["react"],
});
const source = outputFiles[0].text.replaceAll('"react"', JSON.stringify(import.meta.resolve("react")));
const { isStaleAvatar } = await import("data:text/javascript," + encodeURIComponent(source));

test("photo links count as stale once they expire", () => {
  const now = 1_800_000_000;
  const link = secs => `https://pps.whatsapp.net/v/a.jpg?ccb=1&oe=${(now + secs).toString(16).toUpperCase()}&_nc=1`;
  assert.ok(isStaleAvatar("", now));
  assert.ok(isStaleAvatar(link(-60), now));
  assert.ok(isStaleAvatar(link(3600), now));
  assert.ok(!isStaleAvatar(link(5 * 86400), now));
  assert.ok(!isStaleAvatar("https://static.whatsapp.net/a.png", now));
});

test("an expired photo is replaced, asked for once, and endless failures stop", async () => {
  const { JSDOM } = await import("jsdom");
  const { act, createElement } = await import("react");
  const { compileFunction } = await import("node:vm");
  const { createRequire } = await import("node:module");
  const { window } = new JSDOM("<!doctype html><body></body>", { url: "https://demo.invalid/" });
  const calls = [];
  Object.assign(globalThis, {
    window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true,
    IntersectionObserver: class {
      constructor(cb) { this.cb = cb; }
      observe() { this.cb([{ isIntersecting: true }]); }
      disconnect() {}
    },
  });
  const entry = fileURLToPath(new URL("../src/components/Avatar.tsx", import.meta.url));
  const { outputFiles } = await build({
    entryPoints: [entry], bundle: true, write: false, packages: "external", platform: "node",
    format: "cjs", jsx: "automatic", define: { __DESKTOP__: "false" },
    plugins: [{ name: "api", setup(b) {
      b.onResolve({ filter: /\/api$/ }, () => ({ path: "api", external: true }));
    } }],
  });
  const module = { exports: {} };
  const load = createRequire(entry);
  compileFunction(outputFiles[0].text, ["module", "exports", "require"])(module, module.exports, name =>
    name === "api"
      ? { refreshAvatar: async (jid, known) => { calls.push([jid, known]); return `https://pps.whatsapp.net/${calls.length}.jpg`; } }
      : load(name));
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.body);
  const old = "https://pps.whatsapp.net/old.jpg?oe=5F000000";
  const show = (...urls) => act(async () => root.render(urls.map((avatarUrl, key) =>
    createElement(module.exports.Avatar, { key, name: "Ana", seed: "1@s.whatsapp.net", avatarUrl }))));
  await show(old, null);
  assert.deepEqual(calls, [["1@s.whatsapp.net", old]]);
  assert.deepEqual([...document.querySelectorAll("img")].map(i => i.src), Array(2).fill("https://pps.whatsapp.net/1.jpg"));

  await show(old);
  for (let i = 0; i < 6; i++) {
    const img = document.querySelector("img");
    if (img) await act(async () => { img.dispatchEvent(new window.Event("error")); });
  }
  assert.equal(calls.length, 3);
  assert.equal(document.querySelector("img"), null);
  assert.match(document.body.textContent, /A/);
  await act(async () => root.unmount());
  window.close();
});
