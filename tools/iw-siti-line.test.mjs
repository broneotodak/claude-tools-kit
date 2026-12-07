import test from "node:test";
import assert from "node:assert/strict";
import { sitiLineState } from "./iw-siti-line.mjs";

const NOW = Date.parse("2026-12-07T05:00:00Z");
const at = (minsAgo) => new Date(NOW - minsAgo * 60000).toISOString();

test("healthy: both reporting, line up", () => {
  assert.equal(sitiLineState({ now: NOW, wl: { reported_at: at(2), meta: { line_state: "up" } }, si: { reported_at: at(1), meta: {} } }).state, "up");
});

test("the sender says logged out → logged_out even if the line watcher still says up (4 Dec: it did)", () => {
  const r = sitiLineState({ now: NOW, wl: { reported_at: at(2), meta: { line_state: "up" } }, si: { reported_at: at(1), meta: { logged_out: true, since: "2026-12-04T05:29:36.000Z", reason: "WhatsApp removed this linked device" } } });
  assert.equal(r.state, "logged_out"); assert.equal(r.loggedOut, true); assert.match(r.detail, /2026-12-04/);
});

test("an old logged_out heartbeat from a dead sender does not count (10 min), the line watcher decides", () => {
  const r = sitiLineState({ now: NOW, wl: { reported_at: at(2), meta: { line_state: "down", reason: "wacli child process dead" } }, si: { reported_at: at(30), meta: { logged_out: true } } });
  assert.equal(r.state, "down"); assert.equal(r.loggedOut, false);
});

test("the line watcher's own logged_out counts; a silent watcher is stale; nothing at all is unknown-stale", () => {
  assert.equal(sitiLineState({ now: NOW, wl: { reported_at: at(3), meta: { line_state: "logged_out" } } }).loggedOut, true);
  assert.match(sitiLineState({ now: NOW, wl: { reported_at: at(45), meta: { line_state: "up" } } }).state, /^stale \(45 min\)$/);
  assert.match(sitiLineState({ now: NOW }).state, /^stale/);
});

test("right after log rotation the watcher says 'unknown' (no log lines): not an outage while the sender answers healthy", () => {
  const healthy = { reported_at: at(2), meta: { line_state: "unknown", reason: "no recognizable log events", healthz: { ok: true, wacli: true, logged_out: false } } };
  assert.equal(sitiLineState({ now: NOW, wl: healthy }).state, "up");
  const noHealth = { reported_at: at(2), meta: { line_state: "unknown", healthz: null } };
  assert.equal(sitiLineState({ now: NOW, wl: noHealth }).state, "unknown");
  assert.equal(sitiLineState({ now: NOW, wl: { reported_at: at(2), meta: { line_state: "unknown", healthz: { wacli: true, logged_out: true } } } }).state, "unknown");
});
