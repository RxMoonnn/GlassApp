import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement, useState } from "react";

const { window } = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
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

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function show(t, props) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  t.after(async () => {
    await act(() => root.unmount());
    host.remove();
  });
  await act(() => root.render(createElement(component.exports.StatusView, {
    glassStyle: "regular", onMarkViewed: async () => {}, onDownloadStatusMedia: async () => null, ...props,
  })));
  return host;
}
const story = (id, author, ago, rest) => ({
  id, author_jid: author + "@lid", author_name: author, timestamp: Math.floor(Date.now() / 1000) - ago,
  kind: "text", text: "Texto " + id, viewed: false, ...rest,
});

test("someone's statuses continue at the first unseen one and wait a second", async t => {
  const viewed = [];
  const host = await show(t, {
    openAuthorJid: "Ana@lid",
    statuses: [story("a1", "Ana", 30, { viewed: true }), story("a2", "Ana", 20), story("a3", "Ana", 10), story("b1", "Beto", 5)],
    onMarkViewed: async id => { viewed.push(id); },
  });
  assert.match(host.textContent, /Texto a2/);
  await act(() => wait(600));
  assert.deepEqual(viewed, []);
  await act(() => wait(600));
  assert.deepEqual(viewed, ["a2"]);
});

test("a video stays still for a second and starts without sound", async t => {
  const played = [];
  window.HTMLMediaElement.prototype.pause = () => {};
  window.HTMLMediaElement.prototype.play = async function () { played.push(this.muted); };
  await show(t, {
    openAuthorJid: "Ana@lid",
    statuses: [story("v", "Ana", 5, { kind: "video", media_data_url: "data:video/mp4;base64,AA==" })],
  });
  await act(() => wait(600));
  assert.deepEqual(played, []);
  await act(() => wait(600));
  assert.deepEqual(played, [true]);
});

test("a story stays paused while it is pressed", async t => {
  const calls = [];
  // There is no real pointer to follow here.
  window.Element.prototype.setPointerCapture = () => {};
  window.HTMLMediaElement.prototype.pause = () => { calls.push("pause"); };
  window.HTMLMediaElement.prototype.play = async () => { calls.push("play"); };
  const host = await show(t, {
    openAuthorJid: "Ana@lid",
    statuses: [story("v", "Ana", 5, { kind: "video", media_data_url: "data:video/mp4;base64,AA==" })],
  });
  await act(() => wait(1100));
  assert.equal(calls.at(-1), "play");
  const press = target => act(() => target.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, button: 0 })));
  const release = () => act(() => window.dispatchEvent(new window.MouseEvent("pointerup")));
  await press(host.querySelector("[data-story] video"));
  assert.equal(calls.at(-1), "pause");
  await act(() => wait(300));
  assert.equal(calls.at(-1), "pause");
  await release();
  assert.equal(calls.at(-1), "play");
  // The buttons and the reply box keep working as before.
  await press(host.querySelector("[data-story] input"));
  assert.equal(calls.at(-1), "play");
  // Releasing a long press does not resume what was paused with its button.
  await act(() => host.querySelector('[aria-label="Pausar estado"]').click());
  await press(host.querySelector("[data-story] video"));
  await act(() => wait(300));
  await release();
  assert.equal(calls.at(-1), "pause");
});

test("a click pauses a story and another click plays it again", async t => {
  const calls = [];
  window.Element.prototype.setPointerCapture = () => {};
  window.HTMLMediaElement.prototype.pause = () => { calls.push("pause"); };
  window.HTMLMediaElement.prototype.play = async () => { calls.push("play"); };
  const host = await show(t, {
    statuses: [story("v", "Ana", 5, { kind: "video", media_data_url: "data:video/mp4;base64,AA==" })],
  });
  await act(() => wait(1100));
  const click = async () => {
    await act(() => host.querySelector("[data-story] video").dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, button: 0 })));
    await act(() => window.dispatchEvent(new window.MouseEvent("pointerup")));
  };
  await click();
  assert.equal(calls.at(-1), "pause");
  await act(() => wait(300));
  assert.equal(calls.at(-1), "pause");
  await click();
  assert.equal(calls.at(-1), "play");
});

test("opening the statuses plays the first one after a second, only while the window is in front", async t => {
  const viewed = [];
  await show(t, { statuses: [story("a", "Ana", 5)], onMarkViewed: async id => { viewed.push(id); } });
  await act(() => window.dispatchEvent(new window.Event("blur")));
  await act(() => wait(1200));
  assert.deepEqual(viewed, []);
  await act(() => window.dispatchEvent(new window.Event("focus")));
  await act(() => wait(600));
  assert.deepEqual(viewed, []);
  await act(() => wait(600));
  assert.deepEqual(viewed, ["a"]);
});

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
  assert.deepEqual(viewed, []);
  assert.equal(previous().disabled, true);
  assert.equal(next().disabled, false);
  // Moving past one that was about to play counts as having seen it.
  await act(() => next().click());
  assert.deepEqual(viewed, ["Alfa"]);
  await act(() => wait(1100));
  assert.deepEqual(viewed, ["Alfa", "Beta"]);
  await act(() => previous().click());
  assert.equal(previous().disabled, true);
  await act(() => next().click());
  await act(() => next().click());
  assert.deepEqual(viewed, ["Alfa", "Beta"]);
  await act(() => wait(1100));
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
