import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { decide, markDelivered, alertText, DEFAULTS } from './decide.mjs';
// Tests must never write into the real watchdog log/state: point them at a temp dir BEFORE index.mjs is loaded.
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
process.env.BDW_STATE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bdw-test-')), 'state.json');
const { probe, sendWhatsApp, sendPush, run } = await import('./index.mjs');

const T0 = Date.UTC(2026, 11, 21, 2, 0, 0), MIN = 60000;
const DOWN = { ok: false, kind: 'dns', detail: 'DNS ENOTFOUND' }, UP = { ok: true };

test('one failed check is not an alert (a blip stays quiet)', () => {
  const r = decide({}, DOWN, T0);
  assert.deepEqual(r.actions, []); assert.equal(r.state.fails, 1);
  const back = decide(r.state, UP, T0 + 5 * MIN);
  assert.deepEqual(back.actions, [], 'a blip that never alerted does not send a "back" message');
  assert.equal(back.state.downSince, null);
});

test('two failed checks in a row alert once, with the cause in plain words and what to do', () => {
  let s = decide({}, DOWN, T0).state;
  const r = decide(s, DOWN, T0 + 5 * MIN);
  assert.equal(r.actions.length, 1); assert.equal(r.actions[0].type, 'alert');
  assert.match(r.actions[0].text, /unreachable since/); assert.match(r.actions[0].text, /Supabase PAUSE/); assert.match(r.actions[0].text, /Billing/); assert.match(r.actions[0].text, /restore neo-brain/);
  assert.doesNotMatch(r.actions[0].text, /eyJ|apikey|Bearer/i);
});

test('no repeat while down until 2 hours, then a "still down" reminder', () => {
  let s = decide({}, DOWN, T0).state;
  let r = decide(s, DOWN, T0 + 5 * MIN); s = markDelivered(r.state, 'alert', T0 + 5 * MIN);
  for (let m = 10; m < 120; m += 5) { r = decide(s, DOWN, T0 + m * MIN); assert.deepEqual(r.actions, [], `minute ${m}`); s = r.state; }
  r = decide(s, DOWN, T0 + 5 * MIN + DEFAULTS.realertMs);
  assert.equal(r.actions[0].type, 'realert'); assert.match(r.actions[0].text, /STILL DOWN/);
});

test('a failed send is retried on the next run (alert not marked delivered)', () => {
  let s = decide({}, DOWN, T0).state;
  let r = decide(s, DOWN, T0 + 5 * MIN);                      // alert produced, send "fails": we do NOT call markDelivered
  assert.equal(r.actions[0].type, 'alert');
  r = decide(r.state, DOWN, T0 + 10 * MIN);
  assert.equal(r.actions[0].type, 'alert', 'asked again');
});

test('recovery sends one "back" message after an alert, and a failed recovery send is retried', () => {
  let s = decide({}, DOWN, T0).state;
  let r = decide(s, DOWN, T0 + 5 * MIN); s = markDelivered(r.state, 'alert', T0 + 5 * MIN);
  r = decide(s, UP, T0 + 65 * MIN);
  assert.equal(r.actions[0].type, 'recovered'); assert.match(r.actions[0].text, /is back/); assert.match(r.actions[0].text, /65 min/);
  const again = decide(r.state, UP, T0 + 70 * MIN);           // send failed: still pending
  assert.equal(again.actions[0].type, 'recovered');
  const done = markDelivered(again.state, 'recovered', T0 + 70 * MIN);
  assert.deepEqual(decide(done, UP, T0 + 75 * MIN).actions, []);
});

test('alert text names the cause per failure kind', () => {
  for (const [kind, rx] of [['dns', /PAUSE/], ['timeout', /not answering/], ['http', /answers but with an error/], ['net', /cannot be reached/]]) assert.match(alertText({ kind, since: T0, now: T0 }), rx);
});

// ---- probe: classification without touching the network ----
const okLookup = async () => ({ address: '1.2.3.4' });
test('probe: DNS NXDOMAIN = dns (a paused project)', async () => {
  const r = await probe({ url: 'https://x.supabase.co', key: 'k', lookup: async () => { const e = new Error('nx'); e.code = 'ENOTFOUND'; throw e; }, fetchFn: async () => { throw new Error('must not fetch'); } });
  assert.deepEqual([r.ok, r.kind], [false, 'dns']);
});
test('probe: 200 ok; 401/403 = reachable (not a database outage); 500/402 = http; abort = timeout; refused = net', async () => {
  const mk = (status) => ({ url: 'https://x.supabase.co', key: 'k', lookup: okLookup, fetchFn: async () => ({ ok: status >= 200 && status < 300, status }) });
  assert.equal((await probe(mk(200))).ok, true);
  assert.equal((await probe(mk(401))).ok, true);
  assert.equal((await probe(mk(403))).ok, true);
  assert.deepEqual([(await probe(mk(500))).ok, (await probe(mk(500))).kind], [false, 'http']);
  assert.equal((await probe(mk(402))).kind, 'http');
  const to = await probe({ url: 'https://x.supabase.co', key: 'k', lookup: okLookup, fetchFn: async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; } });
  assert.equal(to.kind, 'timeout');
  const net = await probe({ url: 'https://x.supabase.co', key: 'k', lookup: okLookup, fetchFn: async () => { const e = new Error('x'); e.cause = { code: 'ECONNREFUSED' }; throw e; } });
  assert.deepEqual([net.kind, net.detail], ['net', 'ECONNREFUSED']);
  assert.equal((await probe({ url: '', key: '' })).kind, 'net');
});

// ---- send + run, against a fake Siti /send (never the real one) ----
function fakeSiti(handler) {
  return new Promise((resolve) => { const reqs = []; const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { reqs.push({ auth: req.headers.authorization, body: JSON.parse(b || '{}') }); handler(res); }); }); srv.listen(0, '127.0.0.1', () => resolve({ srv, reqs, base: `http://127.0.0.1:${srv.address().port}` })); });
}
test('sendWhatsApp posts {type:send,toJid,text} with the bearer token; dry-run sends NOTHING', async () => {
  const f = await fakeSiti((res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true })); });
  try {
    assert.equal(await sendWhatsApp('hello', { base: f.base, token: 'tok', to: '60100000000@s.whatsapp.net', dry: false }), true);
    assert.deepEqual(f.reqs[0], { auth: 'Bearer tok', body: { type: 'send', toJid: '60100000000@s.whatsapp.net', text: 'hello' } });
    assert.equal(await sendWhatsApp('should not leave', { base: f.base, token: 'tok', dry: true }), true);
    assert.equal(f.reqs.length, 1, 'dry-run made no request');
  } finally { f.srv.close(); }
});
test('sendWhatsApp: refused (400/401) or unreachable = false so the run retries', async () => {
  const bad = await fakeSiti((res) => { res.statusCode = 401; res.end(JSON.stringify({ ok: false })); });
  try { assert.equal(await sendWhatsApp('x', { base: bad.base, token: 'wrong', dry: false }), false); } finally { bad.srv.close(); }
  assert.equal(await sendWhatsApp('x', { base: 'http://127.0.0.1:1', token: 't', dry: false }), false);
});
test('run(): down twice -> exactly one send; state persisted; failed send leaves it undelivered', async () => {
  let store = {}; const sent = [];
  const deps = { probeFn: async () => DOWN, load: () => store, save: (s) => { store = s; } };
  await run({ ...deps, now: T0, sendFn: async (t) => { sent.push(t); return true; } });
  assert.equal(sent.length, 0);
  await run({ ...deps, now: T0 + 5 * MIN, sendFn: async (t) => { sent.push(t); return true; } });
  assert.equal(sent.length, 1); assert.ok(store.alertedAt);
  await run({ ...deps, now: T0 + 10 * MIN, sendFn: async (t) => { sent.push(t); return true; } });
  assert.equal(sent.length, 1, 'no second alert');
  let store2 = {}; const deps2 = { probeFn: async () => DOWN, load: () => store2, save: (s) => { store2 = s; } };
  await run({ ...deps2, now: T0, sendFn: async () => false }); await run({ ...deps2, now: T0 + 5 * MIN, sendFn: async () => false });
  assert.equal(store2.alertedAt ?? null, null, 'send failed, so not marked delivered');
});

test('push: no topic file = quiet false; with a topic it posts to ntfy with an urgent title; failure = false', async () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bdw-ntfy-')), 'ntfy.json');
  assert.equal(await sendPush('x', { file: f, dry: false }), false);
  fs.writeFileSync(f, JSON.stringify({ topic: 'naca-test-topic' }));
  const seen = [];
  assert.equal(await sendPush('db down', { file: f, dry: false, fetchFn: async (u, o) => { seen.push({ u, o }); return { ok: true }; } }), true);
  assert.equal(seen[0].u, 'https://ntfy.sh/naca-test-topic'); assert.equal(seen[0].o.headers.Priority, 'urgent'); assert.equal(seen[0].o.body, 'db down');
  assert.equal(await sendPush('db down', { file: f, dry: false, fetchFn: async () => { throw new Error('net'); } }), false);
  assert.equal(await sendPush('x', { file: f, dry: true, fetchFn: async () => { throw new Error('must not call'); } }), true);
});
test('run(): delivered if EITHER channel works (WhatsApp dead, push ok) and still retried if BOTH fail', async () => {
  let store = {}; const deps = { probeFn: async () => DOWN, load: () => store, save: (s) => { store = s; } };
  await run({ ...deps, now: T0, sendFn: async () => false, pushFn: async () => true });
  await run({ ...deps, now: T0 + 5 * MIN, sendFn: async () => false, pushFn: async () => true });
  assert.ok(store.alertedAt, 'push alone counts as delivered');
  let s2 = {}; const d2 = { probeFn: async () => DOWN, load: () => s2, save: (s) => { s2 = s; } };
  await run({ ...d2, now: T0, sendFn: async () => false, pushFn: async () => false });
  await run({ ...d2, now: T0 + 5 * MIN, sendFn: async () => false, pushFn: async () => false });
  assert.equal(s2.alertedAt ?? null, null);
});
