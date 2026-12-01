import test from "node:test";
import assert from "node:assert/strict";
import { plainify } from "./iw-plain.mjs";

test("a known key gets a plain headline, what-to-do, and keeps the technical text underneath", () => {
  const r = plainify({ key: "posture:tr-home:funnel", level: "critical", host: "tr-home", signal: "Tailscale Funnel exposed on tr-home", body: "ts_funnel yes" });
  assert.match(r.signal, /exposed to the whole internet/);
  assert.match(r.body, /What to do:/);
  assert.match(r.body, /technical detail/);
  assert.match(r.body, /Tailscale Funnel exposed on tr-home/);
  assert.match(r.body, /ts_funnel yes/);
  assert.ok(!r.short.includes("ts_funnel"), "SMS text stays short");
});

test("unknown keys and already-plain families pass through unchanged (fail safe)", () => {
  for (const key of ["brain:agent:foo", "resources:edge:disk:/", "something:new"]) {
    const r = plainify({ key, level: "warning", signal: "S", body: "B" });
    assert.deepEqual([r.signal, r.body], ["S", "B"], key);
  }
});

test("login wording follows the level", () => {
  assert.match(plainify({ key: "login:1.2.3.4:abcd", level: "critical", host: "edge" }).signal, /Unrecognised login/);
  assert.match(plainify({ key: "login:1.2.3.4:abcd", level: "warning", host: "edge" }).signal, /new place/);
});

test("egress and other change pages are told apart", () => {
  assert.match(plainify({ key: "change:edge:egress:node -> 1.2.3.4", host: "edge" }).signal, /new outside address/);
  assert.match(plainify({ key: "change:edge:authkeys", level: "critical", host: "edge" }).signal, /Access settings changed/);
});

test("every rule gives all three parts, with no leftover jargon placeholders", () => {
  const keys = ["maint:x:1", "silent:sentinel-x", "login:i:f", "sudo:x:y", "tsssh:x", "posture:x:tsssh", "tailnet:ssh:x", "users:x", "pkg:x", "change:x:egress:l", "change:x:cron",
    "posture:x:pw", "posture:x:funnel", "posture:x:preload", "tailnet:new:x", "github:key:k", "github:public:r", "github:event:1", "hetzner:server:s", "hetzner:key:k",
    "brain:auth-users", "watchdog:stale", "siti:line", "vault:unknown:w", "vault:bulk:w", "vault:never:w", "vault:new:w:s", "lane:run_task:edge-cc", "lane:self-repair",
    "spend:daily-crit", "spend:daily-warn", "token:github:t", "token:github:t:expiry", "token:openai:k:expiry", "door:site", "lab-egress:edge"];
  for (const key of keys) {
    const r = plainify({ key, level: "warning", host: "edge", signal: "SIG", body: "BODY" });
    assert.notEqual(r.signal, "SIG", `${key} has a rule`);
    assert.match(r.body, /What to do:/, key);
    assert.ok(!/undefined|null|\[object/.test(r.signal + r.body), key);
  }
});

test("a null host reads naturally", () => {
  assert.match(plainify({ key: "silent:sentinel-x", host: null }).signal, /^a machine has stopped/);
});
