// iw-outbound-line — the one line about Siti's own sends in the 08:45 security line.
//   "Siti sent 24h: 41 sent · 0 failed · 0 uncertain · 2 refused · 3 unlabelled"  (+ lag / dead letters only when they are not zero)
// Numbers come from neo-brain rpc outbound_daily_summary (live rows only) and the siti-ingest heartbeat.

export function outboundLine(summary, heartbeatMeta = {}) {
  if (!summary || typeof summary !== "object") return "Siti sent 24h: record unavailable";
  const n = (k) => Number(summary[k] || 0);
  const parts = [`${n("sent")} sent`, `${n("failed")} failed`, `${n("uncertain")} uncertain`, `${n("refused")} refused`];
  if (n("held")) parts.push(`${n("held")} hub-only`);
  if (n("in_flight")) parts.push(`${n("in_flight")} in flight`);
  parts.push(`${n("unlabelled")} unlabelled`);
  const lag = n("max_lag_sec"); if (lag > 120) parts.push(`record lag ${Math.round(lag / 60)}m`);
  const dead = Number(heartbeatMeta?.dead_letters || 0); if (dead) parts.push(`${dead} dead letters`);
  const miss = Number(heartbeatMeta?.record_misses || 0); if (miss) parts.push(`${miss} record misses`);
  const backlog = Number(heartbeatMeta?.record_backlog || 0); if (backlog > 20) parts.push(`backlog ${backlog}`);
  return `Siti sent 24h: ${parts.join(" · ")}`;
}
