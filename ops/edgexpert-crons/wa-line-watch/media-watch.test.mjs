import test from 'node:test';
import assert from 'node:assert/strict';
import { mediaVerdict, MEDIA_REALERT_MS } from './media-watch.mjs';

const T0 = 1_000_000_000_000, MIN = 60000;
test('older siti-ingest (no media block): silent', () => assert.equal(mediaVerdict({ ok: true }, {}, T0).alert, null));
test('ready: silent', () => assert.equal(mediaVerdict({ media: { ready: true } }, {}, T0).alert, null));
test('not ready for 5 min: starts the clock, no page yet', () => {
  const r = mediaVerdict({ media: { ready: false } }, {}, T0);
  assert.equal(r.alert, null); assert.equal(r.state.mediaDownSince, T0);
});
test('not ready for 16 min: pages once, with the dropped count', () => {
  const r = mediaVerdict({ media: { ready: false, dropped: 2 } }, { mediaDownSince: T0 }, T0 + 16 * MIN);
  assert.match(r.alert, /cannot save photos or voice notes/); assert.match(r.alert, /2 file/);
  const again = mediaVerdict({ media: { ready: false } }, r.state, T0 + 20 * MIN);
  assert.equal(again.alert, null, 'no repeat inside 6 h');
  const later = mediaVerdict({ media: { ready: false } }, r.state, T0 + 16 * MIN + MEDIA_REALERT_MS + MIN);
  assert.ok(later.alert, 'repeats after 6 h');
});
test('recovers: says so once, only if it had paged', () => {
  const paged = mediaVerdict({ media: { ready: false } }, { mediaDownSince: T0 }, T0 + 20 * MIN);
  const ok = mediaVerdict({ media: { ready: true } }, paged.state, T0 + 30 * MIN);
  assert.match(ok.alert, /again/); assert.equal(ok.state.mediaDownSince, null);
  assert.equal(mediaVerdict({ media: { ready: true } }, ok.state, T0 + 35 * MIN).alert, null);
  const brief = mediaVerdict({ media: { ready: false } }, {}, T0);
  assert.equal(mediaVerdict({ media: { ready: true } }, brief.state, T0 + 3 * MIN).alert, null, 'a short blip that never paged stays quiet');
});
