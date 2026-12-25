import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

const { window } = new JSDOM("<!doctype html><body></body>");
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true,
  IntersectionObserver: class { observe() {} disconnect() {} } });
after(() => window.close());
const { createRoot } = await import("react-dom/client");
const entry = fileURLToPath(new URL("../src/components/ChannelsView.tsx", import.meta.url));
const { outputFiles } = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  define: { __DESKTOP__: "false" },
  packages: "external",
  external: ["./ChatView"],
  platform: "node",
  format: "cjs",
  jsx: "automatic",
});
const component = { exports: {} };
const load = createRequire(entry);
// Inspect the props passed to the reader without booting its media and network effects.
function ChatView({ chat, messages, readOnly }) {
  return createElement("output", { "data-readonly": String(readOnly) },
    chat.jid + " / " + messages.map(m => m.chat_jid).join(","));
}
compileFunction(outputFiles[0].text, ["module", "exports", "require"], { filename: entry })(
  component, component.exports, name => name === "./ChatView" ? { ChatView } : load(name)
);

const chats = ["Alfa", "Beta"].map((name, i) => ({
  name, jid: name + "@newsletter", timestamp: 100 + i, last_message: "Mensaje " + i,
}));
async function mount(t, selectedChannelJid) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const selections = [];
  t.after(async () => {
    await act(() => root.unmount());
    host.remove();
  });
  await act(() => root.render(createElement(component.exports.ChannelsView, {
    chats, selectedChannelJid, messages: [{ chat_jid: selectedChannelJid }],
    onSelectChannel: jid => selections.push(jid),
  })));
  async function search(value) {
    const input = host.querySelector("input");
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    await act(() => {
      setter.call(input, value);
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
  }
  return { host, selections, search };
}

test("filtering channels keeps the selected heading paired with the correct read-only feed", async t => {
  const { host, selections, search } = await mount(t, chats[0].jid);
  for (const query of ["Beta", "nadie", " Mensaje 1 "]) {
    await search(query);
    assert.equal(host.querySelector("output")?.textContent, "Alfa@newsletter / Alfa@newsletter");
    assert.equal(host.querySelector("output")?.dataset.readonly, "true");
    assert.ok(host.querySelector("aside").textContent.includes(query === "nadie" ? "Sin resultados" : "Beta"));
    assert.deepEqual(selections, []);
  }
  const beta = [...host.querySelectorAll("aside button")].find(button => button.textContent.includes("Beta"));
  await act(() => beta.click());
  assert.deepEqual(selections, [chats[1].jid]);
});

test("a removed channel requests a fresh selection before showing any posts", async t => {
  const { host, selections } = await mount(t, "removed@newsletter");
  assert.deepEqual(selections, [chats[1].jid]);
  assert.equal(host.querySelector("output"), null);
});
