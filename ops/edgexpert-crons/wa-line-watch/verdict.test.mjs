import test from "node:test";
import assert from "node:assert/strict";
import { classifyLine, verdictFromEvents, pm2Env } from "./verdict.mjs";

const NOW = Date.parse("2026-12-04T06:00:00Z");
const ev = (kind, tag, minsAgo = 1) => ({ ts: NOW - minsAgo * 60000, kind, tag, line: `x ${kind}` });

test("the 4 Dec log lines are recognised as LOGGED OUT, a normal socket blip is not", () => {
  assert.deepEqual(classifyLine("[Client INFO] Got device removed stream error, sending LoggedOut event and deleting session"), { kind: "down", tag: "logged_out" });
  assert.deepEqual(classifyLine("[ingest] wacli send_result: FAIL to=1@s.whatsapp.net err=the store doesn't contain a device JID"), { kind: "down", tag: "logged_out" });
  assert.deepEqual(classifyLine("Error reading from websocket: failed to get reader"), { kind: "transient", tag: undefined });
  assert.deepEqual(classifyLine("[Client INFO] Successfully paired 60126714634:12@s.whatsapp.net"), { kind: "up", tag: undefined });
  assert.equal(classifyLine("nothing interesting"), null);
});

test("logged out is definitive: the sender's own health wins over a stale 'up' event in the log tail", () => {
  const v = verdictFromEvents([ev("up")], { ok: false, wacli: false, logged_out: true, since: "2026-12-04T05:29:36Z", reason: "WhatsApp removed this linked device" }, { now: NOW });
  assert.equal(v.state, "down"); assert.equal(v.tag, "logged_out"); assert.match(v.reason, /QR re-link/);
  assert.equal(v.since, Date.parse("2026-12-04T05:29:36Z"));
});

test("a logged-out line in the log (healthz older / unreachable) gives the same tagged verdict", () => {
  const v = verdictFromEvents([ev("up", undefined, 30), ev("down", "logged_out", 5)], { ok: true, wacli: true }, { now: NOW });
  assert.equal(v.state, "down"); assert.equal(v.tag, "logged_out");
});

test("a later re-pair ('up') clears it; transient errors keep their grace window; wacli:false is plain down (restartable)", () => {
  assert.equal(verdictFromEvents([ev("down", "logged_out", 10), ev("up", undefined, 1)], { ok: true, wacli: true }, { now: NOW }).state, "up");
  assert.equal(verdictFromEvents([ev("transient", undefined, 1)], { wacli: true }, { now: NOW }).state, "up");
  assert.equal(verdictFromEvents([ev("transient", undefined, 10)], { wacli: true }, { now: NOW }).state, "down");
  const d = verdictFromEvents([ev("up")], { wacli: false }, { now: NOW });
  assert.equal(d.state, "down"); assert.equal(d.tag, undefined);
});

test("pm2Env puts node first on cron's bare PATH (pm2 needs `env node`) without duplicating it or losing the rest", () => {
  const e = pm2Env({ PATH: "/usr/bin:/bin", HOME: "/home/neo" }, "/n/bin");
  assert.equal(e.PATH, "/n/bin:/usr/bin:/bin"); assert.equal(e.HOME, "/home/neo");
  assert.equal(pm2Env({ PATH: "/n/bin:/usr/bin" }, "/n/bin").PATH, "/n/bin:/usr/bin");
  assert.equal(pm2Env({}, "/n/bin").PATH, "/n/bin:/usr/bin:/bin");
});
