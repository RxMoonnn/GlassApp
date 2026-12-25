import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const config = JSON.parse(read("src-tauri/tauri.conf.json"));

test("installer and package versions match", () => {
  const version = JSON.parse(read("package.json")).version;
  assert.equal(config.version, version);
  assert.equal(JSON.parse(read("package-lock.json")).packages[""].version, version);
  assert.equal(read("src-tauri/Cargo.toml").match(/^version = "([^"]+)"/m)?.[1], version);
  assert.deepEqual(config.bundle.targets, ["nsis"]);
});

test("production CSP restricts scripts and embedded objects", () => {
  const csp = config.app.security.csp;
  assert.ok(csp.includes("script-src 'self';"));
  assert.ok(csp.includes("object-src 'none';"));
  assert.ok(csp.includes("frame-src 'none';"));
});

test("desktop API commands are registered by the Rust backend", () => {
  const dispatch = read("src-tauri/src/lib.rs").split("tauri::generate_handler![")[1].split("];")[0];
  for (const file of ["src/api.ts", "src/utils/savedFiles.ts", "src/components/DeviceSettings.tsx"]) {
    const commands = Array.from(read(file).matchAll(/invoke(?:<[^>]*>)?\("([a-z_]+)"/g), match => match[1]);
    assert.ok(commands.length > 0);
    for (const command of commands) {
      assert.ok(dispatch.split(",").some(line => line.trim().split("::").at(-1) === command), command);
    }
  }
});

test("desktop API calls use the argument names the Rust commands expect", () => {
  const rust = read("src-tauri/src/lib.rs") + read("src-tauri/src/downloads.rs") + read("src-tauri/src/desktop.rs") + read("src-tauri/src/previews.rs") + read("src-tauri/src/call_popup.rs") + read("src-tauri/src/call_video.rs") + read("src-tauri/src/notifications.rs") + read("src-tauri/src/updates.rs") + read("src-tauri/src/vault.rs");
  const camel = name => name.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
  let checked = 0;
  for (const [, command, body] of read("src/api.ts").matchAll(/invoke(?:<[^>]*>)?\("([a-z_]+)"(?:,\s*\{([^}]*)\})?/g)) {
    const params = rust.match(new RegExp(`fn ${command}\\(([\\s\\S]*?)\\)\\s*(?:->|\\{)`))?.[1];
    assert.ok(params !== undefined, command);
    const expected = Array.from(params.matchAll(/(\w+)\s*:\s*([^,]+(?:<[^>]*>)?)/g))
      .filter(([, , type]) => !/State<|AppHandle|Window<|Request</.test(type))
      .filter(([, , type]) => !type.trim().startsWith("Option<"))
      .map(([, name]) => camel(name));
    const sent = (body ?? "").split(",").map(arg => arg.split(":")[0].trim()).filter(Boolean);
    for (const name of expected) assert.ok(sent.includes(name), `${command}: falta ${name}`);
    checked++;
  }
  assert.ok(checked > 40);
});
