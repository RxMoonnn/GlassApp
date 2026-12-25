import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CRISTAL, panelAlpha, parseCristal } from "../src/utils/cristal.ts";

test("damaged or missing Cristal settings fall back field by field", () => {
  assert.deepEqual(parseCristal(null), DEFAULT_CRISTAL);
  assert.deepEqual(parseCristal("{"), DEFAULT_CRISTAL);
  assert.deepEqual(parseCristal('{"on":true,"wall":"nope","clarity":900}'), {
    ...DEFAULT_CRISTAL,
    on: true,
    clarity: 100,
  });
});

test("saved Cristal settings survive a round trip", () => {
  const saved = { on: true, wall: "lagoon", clarity: 35, lens: false };
  assert.deepEqual(parseCristal(JSON.stringify(saved)), saved);
});

test("panels never get more transparent than the readable floor", () => {
  assert.equal(panelAlpha(0), 0.95);
  assert.equal(panelAlpha(100), 0.55);
});
