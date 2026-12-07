import test from "node:test";
import assert from "node:assert/strict";
import { bulkLimit } from "./iw-vault-limit.mjs";

const cfg = { bulk_distinct: 25, human_bulk: 10, human_keys: ["vault_app_iphone"], bulk_by_key: { edge: 40 } };

test("a key with its own line uses it; everyone else keeps the default", () => {
  assert.equal(bulkLimit(cfg, "edge"), 40);
  assert.equal(bulkLimit(cfg, "tr_office"), 25);
  assert.equal(bulkLimit({ ...cfg, bulk_by_key: undefined }, "edge"), 25);
});

test("the human-driven key keeps its own tighter line and cannot be raised by bulk_by_key", () => {
  assert.equal(bulkLimit({ ...cfg, bulk_by_key: { vault_app_iphone: 500 } }, "vault_app_iphone"), 10);
});

test("junk values in the config fall back to the default", () => {
  for (const v of [0, -5, "abc", null, undefined, NaN]) assert.equal(bulkLimit({ ...cfg, bulk_by_key: { edge: v } }, "edge"), 25, String(v));
});

test("the edge line sits above the 26-secret batch that paged on 4 Dec and below a whole-vault sweep", () => {
  assert.ok(26 <= bulkLimit(cfg, "edge")); assert.ok(bulkLimit(cfg, "edge") < 100);
});
