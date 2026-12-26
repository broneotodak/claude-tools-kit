#!/usr/bin/env node
// brain-down-watch: tells Neo on WhatsApp when neo-brain (the Supabase database) is unreachable, WITHOUT using that database.
// Cron on EdgeXpert every 5 minutes. Zero dependencies. See decide.mjs for why it exists and the rules.
//
//   node --env-file=/home/neo/naca/siti/.env index.mjs              normal run (cron)
//   BDW_DRY_RUN=1 node ... index.mjs                                  checks + decides, PRINTS what it would send, sends nothing
//   node ... index.mjs --selftest                                     proves the send path (auth + endpoint) with a request Siti REFUSES (empty text): nothing is sent
//
// env: NEO_BRAIN_URL, NEO_BRAIN_SERVICE_ROLE_KEY, SEND_API_TOKEN (from the siti .env); optional BDW_URL (test override),
//      BDW_STATE, BDW_TO, BDW_SEND_BASE, BDW_DRY_RUN, BDW_TIMEOUT_MS.
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import dns from 'node:dns/promises';
import os from 'node:os';
import path from 'node:path';
import { decide, markDelivered } from './decide.mjs';

const BRAIN_URL = (process.env.BDW_URL || process.env.NEO_BRAIN_URL || '').replace(/\/$/, '');
const KEY = process.env.NEO_BRAIN_SERVICE_ROLE_KEY || '';
const TOKEN = process.env.SEND_API_TOKEN || '';
const SEND_BASE = process.env.BDW_SEND_BASE || 'http://127.0.0.1:3501';
const TO = process.env.BDW_TO || '60177519610@s.whatsapp.net';
const STATE_FILE = process.env.BDW_STATE || path.join(os.homedir(), '.brain-down-watch', 'state.json');
const LOG_FILE = path.join(path.dirname(STATE_FILE), 'brain-down-watch.log');
const DRY = process.env.BDW_DRY_RUN === '1';
const TIMEOUT = Number(process.env.BDW_TIMEOUT_MS || 10_000);
// Second channel (24 Dec 2026): a push to Neo's phone through ntfy.sh, a DIFFERENT vendor from WhatsApp/Twilio so one lapsed bill cannot silence every
// alert at once. The topic name is the secret (random, 24 hex); it lives only in this root-readable file, never in code or logs.
const NTFY_FILE = process.env.BDW_NTFY || path.join(path.dirname(STATE_FILE), 'ntfy.json');

const log = (m) => { const line = `${new Date().toISOString()} ${m}`; console.log(line); try { mkdirSync(path.dirname(LOG_FILE), { recursive: true }); appendFileSync(LOG_FILE, line + '\n'); } catch { /* logging must not matter */ } };

/** Check the database from the outside. Never throws. */
export async function probe({ url = BRAIN_URL, key = KEY, timeoutMs = TIMEOUT, fetchFn = fetch, lookup = dns.lookup } = {}) {
  let host;
  try { host = new URL(url).hostname; } catch { return { ok: false, kind: 'net', detail: 'no database address configured' }; }
  try { await lookup(host, { family: 4 }); }
  catch (e) { return { ok: false, kind: e?.code === 'ENOTFOUND' ? 'dns' : 'net', detail: `DNS ${e?.code || e?.message}` }; }
  try {
    const r = await fetchFn(`${url}/rest/v1/agent_registry?select=agent_name&limit=1`, { headers: { apikey: key, Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (r.ok) return { ok: true };
    // 401/403 = the database answered but rejected the key: it is UP (a key problem is a different alarm), do not cry wolf.
    if (r.status === 401 || r.status === 403) return { ok: true, note: `reachable, key refused (${r.status})` };
    return { ok: false, kind: 'http', detail: `HTTP ${r.status}` };
  } catch (e) {
    const t = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    return { ok: false, kind: t ? 'timeout' : 'net', detail: t ? `no answer in ${timeoutMs / 1000}s` : String(e?.cause?.code || e?.message || e) };
  }
}

/** One push to Neo's phone via ntfy. Returns true only when ntfy accepted it. No topic file = channel not set up = false (quietly). */
export async function sendPush(text, { file = NTFY_FILE, fetchFn = fetch, dry = DRY } = {}) {
  let cfg; try { cfg = JSON.parse(readFileSync(file, 'utf8')); } catch { return false; }
  if (!cfg?.topic) return false;
  if (dry) { log('[dry-run] would push to the phone'); return true; }
  try {
    const r = await fetchFn(`${cfg.server || 'https://ntfy.sh'}/${cfg.topic}`, { method: 'POST', headers: { Title: text.startsWith('✅') ? 'neo-brain is back' : 'neo-brain is DOWN', Priority: text.startsWith('✅') ? 'default' : 'urgent', Tags: text.startsWith('✅') ? 'white_check_mark' : 'rotating_light' }, body: text, signal: AbortSignal.timeout(15_000) });
    return r.ok;
  } catch (e) { log(`push failed: ${e?.name || 'error'}`); return false; }
}

/** One WhatsApp through Siti's local sender. Returns true only when Siti accepted it. */
export async function sendWhatsApp(text, { base = SEND_BASE, token = TOKEN, to = TO, fetchFn = fetch, dry = DRY } = {}) {
  if (dry) { log(`[dry-run] would send to ${to}: ${text.replace(/\n/g, ' | ')}`); return true; }
  try {
    const r = await fetchFn(`${base}/send`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ type: 'send', toJid: to, text }), signal: AbortSignal.timeout(20_000) });
    const j = await r.json().catch(() => ({}));
    return r.ok && j.ok !== false;
  } catch (e) { log(`send failed: ${e?.message || e}`); return false; }
}

function loadState() { try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { return {}; } }
function saveState(s) { try { mkdirSync(path.dirname(STATE_FILE), { recursive: true }); writeFileSync(STATE_FILE, JSON.stringify(s)); } catch (e) { log(`state save failed: ${e.message}`); } }

export async function run({ now = Date.now(), probeFn = probe, sendFn = sendWhatsApp, pushFn = sendPush, load = loadState, save = saveState } = {}) {
  const result = await probeFn();
  const { state, actions } = decide(load(), result, now);
  let st = state;
  for (const a of actions) {
    // Both channels, independently; delivered if EITHER got through (so a dead WhatsApp line or a dead push service never hides the alert).
    const [wa, push] = await Promise.all([sendFn(a.text), pushFn(a.text)]);
    const ok = wa || push;
    log(`${a.type} whatsapp=${wa ? 'ok' : 'no'} push=${push ? 'ok' : 'no'}`);
    log(`${a.type} ${ok ? (DRY ? 'would be sent (dry-run, nothing left this machine)' : 'sent') : 'NOT sent (will retry next run)'}`);
    if (ok) st = markDelivered(st, a.type, now);
  }
  save(st);
  log(`${result.ok ? 'ok' : `DOWN ${result.kind}`}${result.detail ? ` · ${result.detail}` : ''}${result.note ? ` · ${result.note}` : ''} · fails=${st.fails || 0}`);
  return { result, actions, state: st };
}

async function selftest() {
  // An empty-text send is REFUSED by Siti (400 "text required"): proves the endpoint is up and our token is accepted, sends nothing.
  const r = await fetch(`${SEND_BASE}/send`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ type: 'send', toJid: TO, text: '' }) });
  const j = await r.json().catch(() => ({}));
  const good = r.status === 400 && /text required/.test(String(j.error || ''));
  const dnsOk = await dns.lookup(new URL(BRAIN_URL).hostname, { family: 4 }).then(() => true, () => false);
  console.log(JSON.stringify({ send_path: good ? 'OK (refused empty text as expected, nothing sent)' : `UNEXPECTED ${r.status} ${JSON.stringify(j).slice(0, 120)}`, token_set: !!TOKEN, brain_dns: dnsOk, to: TO }));
  process.exit(good ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes('--selftest')) await selftest();
  else await run();
}
