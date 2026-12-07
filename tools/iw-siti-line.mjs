// iw-siti-line — what state is Siti's WhatsApp line in, from the two heartbeats we have?
//   siti-ingest   (the sender itself; reports logged_out honestly since Dec 2026)
//   wa-line-watch (cron */5; log patterns + restart attempts; the second opinion)
// Returns { state, loggedOut, detail } where state is 'up' or what to show in the page ('logged_out', 'down', 'stale (N min)', '?').

const mins = (at, now) => (at ? Math.round((now - new Date(at).getTime()) / 60000) : Infinity);

export function sitiLineState({ wl, si, now = Date.now() } = {}) {
  const siLoggedOut = si?.meta?.logged_out === true && mins(si?.reported_at, now) < 10;
  if (siLoggedOut) return { state: 'logged_out', loggedOut: true, detail: `since ${si.meta.since || '?'} — ${si.meta.reason || 'WhatsApp removed the linked device'}` };
  const age = mins(wl?.reported_at, now);
  if (age > 20) return { state: `stale (${Number.isFinite(age) ? age : '?'} min)`, loggedOut: false, detail: 'the line watcher has stopped reporting' };
  const st = wl?.meta?.line_state || '?';
  // 'unknown' = the watcher found no recognisable log lines (right after log rotation the logs are empty). If the sender itself
  // answers healthy, that is not an outage: never page (critical SMS) for it.
  if (st === 'unknown' && wl?.meta?.healthz?.wacli === true && wl?.meta?.healthz?.logged_out !== true) return { state: 'up', loggedOut: false, detail: 'no recent log lines, sender healthy' };
  return { state: st, loggedOut: st === 'logged_out', detail: st === 'up' ? '' : (wl?.meta?.reason || '') };
}
