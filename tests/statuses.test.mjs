import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement, useState } from "react";

const { window } = new JSDOM("<!doctype html><body></body>");
// Step through each story using the actual navigation buttons, independent of wall time.
window.requestAnimationFrame = () => 1;
window.cancelAnimationFrame = () => {};
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true,
  IntersectionObserver: class { observe() {} disconnect() {} } });
after(() => window.close());
const { createRoot } = await import("react-dom/client");
const entry = fileURLToPath(new URL("../src/components/StatusView.tsx", import.meta.url));
const { outputFiles } = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  define: { __DESKTOP__: "false" },
  platform: "node",
  packages: "external",
  format: "cjs",
  jsx: "automatic",
});
const component = { exports: {} };
compileFunction(outputFiles[0].text, ["module", "exports", "require"], { filename: entry })(
  component, component.exports, createRequire(entry)
);

test("marking a story viewed does not skip the next author or replay a previous one", async t => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  t.after(async () => {
    await act(() => root.unmount());
    host.remove();
  });
  const viewed = [];
  const now = Math.floor(Date.now() / 1000);
  const stories = ["Alfa", "Beta", "Gamma", "Muted"].map((name, i) => ({
    id: name,
    author_jid: name + "@s.whatsapp.net",
    author_name: name,
    timestamp: now - 60 * i,
    kind: "text",
    text: "Estado " + name,
    muted: name === "Muted",
    viewed: false,
  }));
  function Fixture() {
    const [statuses, setStatuses] = useState(stories);
    return createElement(component.exports.StatusView, {
      statuses,
      glassStyle: "regular",
      onMarkViewed: async id => {
        viewed.push(id);
        setStatuses(prev => prev.map(item => item.id === id ? { ...item, viewed: true } : item));
      },
    });
  }
  await act(() => root.render(createElement(Fixture)));
  const next = () => host.querySelector('[aria-label="Siguiente estado"]');
  const previous = () => host.querySelector('[aria-label="Estado anterior"]');
  assert.deepEqual(viewed, ["Alfa"]);
  assert.equal(previous().disabled, true);
  assert.equal(next().disabled, false);
  await act(() => next().click());
  assert.deepEqual(viewed, ["Alfa", "Beta"]);
  await act(() => previous().click());
  assert.equal(previous().disabled, true);
  await act(() => next().click());
  await act(() => next().click());
  assert.deepEqual(viewed, ["Alfa", "Beta", "Gamma"]);
  assert.equal(next().disabled, true);
});

test("the next stories are fetched before they are opened", async t => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  t.after(async () => {
    await act(() => root.unmount());
    host.remove();
  });
  const now = Math.floor(Date.now() / 1000);
  const statuses = ["a", "b", "c", "d", "e", "f"].map((id, i) => ({
    id, author_jid: "ana@s.whatsapp.net", author_name: "Ana", timestamp: now - 100 + i,
    kind: "image", has_hd_media: true, media_data_url: "data:image/jpeg;base64,AA==", viewed: true,
  }));
  const asked = [];
  await act(() => root.render(createElement(component.exports.StatusView, {
    statuses,
    glassStyle: "regular",
    onMarkViewed: async () => {},
    onDownloadStatusMedia: async id => { asked.push(id); return null; },
  })));
  assert.deepEqual(asked, ["a", "b", "c", "d"]);
  await act(() => host.querySelector('[aria-label="Siguiente estado"]').click());
  assert.deepEqual(asked, ["a", "b", "c", "d", "e"]);
});
