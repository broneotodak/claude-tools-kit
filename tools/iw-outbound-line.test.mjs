import test from "node:test";
import assert from "node:assert/strict";
import { outboundLine } from "./iw-outbound-line.mjs";

test("a normal day", () => {
  assert.equal(outboundLine({ sent: 41, failed: 0, uncertain: 0, refused: 2, unlabelled: 3, held: 0, in_flight: 0, max_lag_sec: 5 }, {}), "Siti sent 24h: 41 sent · 0 failed · 0 uncertain · 2 refused · 3 unlabelled");
});
test("lag, dead letters, misses and backlog show only when they matter", () => {
  const s = outboundLine({ sent: 1, failed: 1, uncertain: 1, refused: 0, unlabelled: 0, held: 2, in_flight: 1, max_lag_sec: 900 }, { dead_letters: 2, record_misses: 1, record_backlog: 50 });
  assert.match(s, /2 hub-only/); assert.match(s, /1 in flight/); assert.match(s, /record lag 15m/); assert.match(s, /2 dead letters/); assert.match(s, /1 record misses/); assert.match(s, /backlog 50/);
});
test("no data says so instead of inventing numbers", () => {
  assert.equal(outboundLine(null), "Siti sent 24h: record unavailable"); assert.equal(outboundLine("x"), "Siti sent 24h: record unavailable");
});
