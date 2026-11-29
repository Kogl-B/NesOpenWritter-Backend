import { test } from "node:test";
import assert from "node:assert/strict";
import { wikiLayoutBroken } from "./wikiLayoutPolicy.js";
test("detects the observed one-column desktop regression and leaves mobile and healthy desktop alone", () => {
  assert.equal(wikiLayoutBroken(1440, "grid", "942px"), true);
  assert.equal(wikiLayoutBroken(1440, "block", "none"), true);
  assert.equal(wikiLayoutBroken(1440, "grid", "226px 1100px"), false);
  assert.equal(wikiLayoutBroken(390, "grid", "390px"), false);
});
