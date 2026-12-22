// brain-down-watch decision logic (pure, no I/O). 22 Dec 2026.
//
// Why this exists: on 21 Dec 2026 Supabase paused neo-brain for ~6 hours (unpaid invoice) and NOBODY was told, because every
// watcher and alert path (wa-line-watch, intrusion-watch, the daily brief) records and sends through that same database.
// This watchdog uses nothing from neo-brain to alert: it checks the database from the outside and, if it stays down, sends one
// WhatsApp through Siti's LOCAL sender (127.0.0.1:3501), which keeps working while the database is down.

export const DEFAULTS = {
  failsBeforeAlert: 2,            // 2 failed checks in a row (cron every 5 min => about 5-10 minutes down) before the first alert
  realertMs: 2 * 3600 * 1000,     // still down: remind every 2 hours
};

const KIND_TEXT = {
  dns: 'the database address no longer exists on the internet. That is what a Supabase PAUSE looks like (usually an unpaid invoice or the plan dropping to Free).',
  timeout: 'the database is not answering (timed out). It may be overloaded, restarting, or the network path is broken.',
  http: 'the database answers but with an error. It may be restoring, overloaded, or paused.',
  net: 'the database cannot be reached from this machine (network error).',
};

const fmtMYT = (ms) => new Date(ms).toLocaleString('en-GB', { timeZone: 'Asia/Kuala_Lumpur', hour12: false, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }).replace(',', '');
const mins = (a, b) => Math.max(0, Math.round((b - a) / 60000));

export function alertText({ kind, detail, since, now, repeat = false }) {
  return [
    repeat ? `🚨 STILL DOWN — Siti's memory database (neo-brain) has been unreachable for ${mins(since, now)} min (since ${fmtMYT(since)} MYT).` : `🚨 Siti's memory database (neo-brain) is unreachable since ${fmtMYT(since)} MYT.`,
    `What I see: ${KIND_TEXT[kind] || KIND_TEXT.net}${detail ? ` (${String(detail).slice(0, 80)})` : ''}`,
    'While it is down Siti cannot remember or look anything up, and the other alerts cannot reach you (they use the same database).',
    'What to do: open supabase.com → organization "neotodak" → Billing. When it is fixed, tell Claude Code: "restore neo-brain".',
  ].join('\n');
}

export function recoveredText({ since, now }) {
  return `✅ Siti's memory database (neo-brain) is back (it was down about ${mins(since, now)} min, since ${fmtMYT(since)} MYT).`;
}

/**
 * @param state  { downSince, fails, alertedAt, lastKind } from the previous run (or {})
 * @param result { ok:boolean, kind?:'dns'|'timeout'|'http'|'net', detail?:string, note?:string }
 * @returns { state, actions: [{ type:'alert'|'realert'|'recovered', text }] }
 */
export function decide(state, result, now, cfg = DEFAULTS) {
  const s = { ...(state || {}) };
  const actions = [];
  if (result.ok) {
    const base = { lastOkAt: now, lastRunAt: now, lastResult: 'ok', fails: 0 };
    if (s.downSince && s.alertedAt) {
      // Keep downSince/alertedAt until the "back" message is actually delivered (markDelivered clears them), so a failed send is retried.
      actions.push({ type: 'recovered', text: recoveredText({ since: s.downSince, now }) });
      return { state: { ...base, downSince: s.downSince, alertedAt: s.alertedAt }, actions };
    }
    return { state: { ...base, downSince: null, alertedAt: null }, actions };   // a short blip that never alerted: forget it quietly
  }
  s.fails = (s.fails || 0) + 1;
  s.downSince = s.downSince || now;
  s.lastKind = result.kind || 'net';
  s.lastRunAt = now; s.lastResult = `down:${s.lastKind}`;
  if (s.fails >= cfg.failsBeforeAlert) {
    if (!s.alertedAt) actions.push({ type: 'alert', text: alertText({ kind: s.lastKind, detail: result.detail, since: s.downSince, now }) });
    else if (now - s.alertedAt >= cfg.realertMs) actions.push({ type: 'realert', text: alertText({ kind: s.lastKind, detail: result.detail, since: s.downSince, now, repeat: true }) });
  }
  return { state: s, actions };
}

/** The caller marks an alert as delivered ONLY after the send succeeded, so a failed send is retried on the next run. */
export function markDelivered(state, actionType, now) {
  if (actionType === 'alert' || actionType === 'realert') return { ...state, alertedAt: now };
  if (actionType === 'recovered') return { ...state, downSince: null, alertedAt: null, fails: 0 };
  return state;
}
