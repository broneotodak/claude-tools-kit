// Pure rule: should wa-line-watch tell Neo that Siti cannot save photos / voice notes?
// Why (Dec 2026): after a reboot the media saving stayed off for 2 days and nothing said so.
// siti-ingest now reports `media` in /healthz. Not ready for 15+ min = page (once per 6 h); ready again = say so.
export const MEDIA_DOWN_MIN = 15;
export const MEDIA_REALERT_MS = 6 * 3600 * 1000;

export function mediaVerdict(hz, st = {}, now = Date.now()) {
  const m = hz?.media;
  if (!m || typeof m.ready !== 'boolean') return { alert: null, state: st }; // older siti-ingest: say nothing
  const s = { ...st };
  if (m.ready) {
    const recovered = s.mediaAlertedAt ? 'Siti can save photos and voice notes again.' : null;
    s.mediaDownSince = null; s.mediaAlertedAt = null;
    return { alert: recovered ? `✅ ${recovered}` : null, state: s };
  }
  s.mediaDownSince = s.mediaDownSince || now;
  const downMin = Math.round((now - s.mediaDownSince) / 60000);
  const due = downMin >= MEDIA_DOWN_MIN && now - (s.mediaAlertedAt || 0) > MEDIA_REALERT_MS;
  if (!due) return { alert: null, state: s };
  s.mediaAlertedAt = now;
  const lost = m.dropped ? ` ${m.dropped} file(s) have been dropped so far.` : '';
  return {
    alert: `⚠️ Siti cannot save photos or voice notes right now (${downMin} min). She cannot hear voice notes until this is fixed.${lost} Cause is usually the NAS storage login or the NAS being unreachable. Check: ssh edge → grep "minio" ~/.pm2/logs/siti-ingest-out.log; recover lost files with tools/recover-media.mjs in siti-ingest.`,
    state: s,
  };
}
