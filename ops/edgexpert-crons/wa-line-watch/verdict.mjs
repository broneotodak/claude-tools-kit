// verdict — pure rules for "is Siti's WhatsApp line working?" (split out of index.mjs so they can be tested).
//
// 4-7 Dec 2026: WhatsApp unlinked Siti's device (SIM out of every phone). siti-ingest's process stayed up and its health said
// ok, and a restart can never fix a logged-out device — it needs a QR re-link by a human. A LOGGED-OUT verdict therefore
// carries tag 'logged_out': the caller must NOT auto-restart, and must tell a human by a channel that does not need Siti.

export const PATTERNS = [
  { re: /wacli connected as/, kind: 'up' },
  { re: /Successfully authenticated/, kind: 'up' },
  { re: /Successfully paired/, kind: 'up' },
  { re: /send_result: OK/, kind: 'up' },
  { re: /send_result: FAIL .*websocket not connected/, kind: 'down' },
  { re: /StreamReplaced/, kind: 'down' },
  // WhatsApp unlinked this device. Restarts can never fix it: a QR re-link (siti-pair.sh + siti-qr) is the only way.
  { re: /device removed stream error|sending LoggedOut event|store doesn'?t contain a device JID/, kind: 'down', tag: 'logged_out' },
  // WA servers force-retire old whatsmeow client versions (~every few months).
  // 2026-08-25: 13h outage where pm2 restarts could never help — needs a rebuild.
  { re: /Client outdated \(405\)/, kind: 'down', tag: 'outdated' },
  { re: /Error reading from websocket/, kind: 'transient' },
];

export function classifyLine(line) {
  for (const { re, kind, tag } of PATTERNS) if (re.test(line)) return { kind, tag };
  return null;
}

/**
 * verdictFromEvents(events, hz, { now, hasOutLogOverride })
 * → { state: 'up'|'down'|'unknown', reason, since, tag? }
 */
export function verdictFromEvents(events, hz, { now = Date.now(), transientGraceMs = 3 * 60 * 1000, hasOutLogOverride = false } = {}) {
  // The sender itself says WhatsApp logged it out (siti-ingest link-state): definitive, whatever the log tail looks like.
  if (hz && hz.logged_out === true) {
    return { state: 'down', tag: 'logged_out', reason: `WhatsApp logged Siti's device out${hz.reason ? ` (${hz.reason})` : ''} — needs a QR re-link`, since: hz.since ? Date.parse(hz.since) || now : now };
  }
  if (hz && hz.wacli === false) return { state: 'down', reason: 'wacli child process dead (healthz wacli:false)', since: now };
  if (!events.length) {
    if (hz === null && !hasOutLogOverride) return { state: 'down', reason: 'send API unreachable and no log events', since: now };
    return { state: 'unknown', reason: 'no recognizable log events', since: null };
  }
  const last = events[events.length - 1];
  if (last.kind === 'up') return { state: 'up', reason: 'last event healthy', since: last.ts };
  if (last.kind === 'down') {
    return { state: 'down', ...(last.tag ? { tag: last.tag } : {}), reason: last.tag === 'logged_out' ? "WhatsApp logged Siti's device out — needs a QR re-link" : `definitive: ${last.line.replace(/^\S+ /, '')}`, since: last.ts };
  }
  // transient socket error — grace for whatsmeow's own reconnect
  if (now - last.ts > transientGraceMs) {
    return { state: 'down', reason: `socket error with no reconnect for ${Math.round((now - last.ts) / 60000)} min`, since: last.ts };
  }
  return { state: 'up', reason: 'transient socket error within grace window', since: last.ts };
}

/**
 * The environment pm2 needs when this runs from cron. pm2's own script starts with `#!/usr/bin/env node`; cron's PATH
 * (/usr/bin:/bin) has no node, so every `pm2 stop|restart` from here failed — including the 405 self-heal on 8 Dec 2026, which
 * built a new WhatsApp client and then could not stop siti-ingest to swap it in (Siti stayed down ~4 h until it was done by hand).
 */
export function pm2Env(base = process.env, nodeBinDir = '/home/neo/.nvm/versions/node/v20.20.2/bin') {
  const rest = String(base.PATH || '/usr/bin:/bin').split(':').filter((p) => p && p !== nodeBinDir);
  return { ...base, PATH: [nodeBinDir, ...rest].join(':') };
}
