#!/usr/bin/env node
// archive-cc-transcripts — keep EVERY raw Claude Code conversation (Neo's words and the answers) on the NAS.
//
// Why (Neo, 12 Dec 2026): "we need all the conversation, it's how I talk with you and all our works". Claude Code deletes its own
// transcript files after ~30 days, and the brain only keeps ONE short summary per session (capture-cc-session.js). This copies the
// raw files (~/.claude/projects/**, includes the auto-memory notes) to the NAS, verified by SHA-256, append-only in spirit: a file that
// grew is re-sent, nothing is ever deleted on the NAS.
//
//   node tools/archive-cc-transcripts.mjs [--dry-run] [--quiet] [--src <dir>] [--host nas-remote] [--dest <dir on NAS>]
//
// Runs from the SessionEnd hook (so each session is archived when it closes) and by hand for a backfill. If the NAS is unreachable it exits 3
// and the NEXT run sends everything that is missing, so nothing is lost by travelling.
// No NAS mount (NAS rule): tar over ssh, then `sha256sum -c` on the NAS side. Files on the NAS are mode 600 in a 700 folder.
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative, sep } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';

export const DEFAULT_HOST = 'nas-remote';
export const DEFAULT_DEST = '/volume1/homes/Neo/cc-transcripts/neo-mbp/projects';

/** Walk a folder, returning relative paths of regular files. Rejects names that would break a line-based list. */
export function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) { const rel = relative(root, p).split(sep).join('/'); if (!/[\n\r\t]/.test(rel)) out.push(rel); }
    }
  };
  walk(root);
  return out.sort();
}

export function sha256File(path) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256'); const s = createReadStream(path);
    s.on('data', (d) => h.update(d)); s.on('error', reject); s.on('end', () => resolve(h.digest('hex')));
  });
}

export const parseManifest = (text) => {
  const m = new Map();
  for (const line of String(text || '').split('\n')) { const [hash, size, ...rest] = line.split('\t'); const rel = rest.join('\t'); if (/^[a-f0-9]{64}$/.test(hash) && rel) m.set(rel, { hash, size: Number(size) }); }
  return m;
};
export const serializeManifest = (m) => [...m.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([rel, v]) => `${v.hash}\t${v.size}\t${rel}`).join('\n') + '\n';

/** Files to send: present locally and missing on the NAS, or with a different hash there. Never returns anything to delete. */
export function diffManifest(local, remote) {
  const send = [];
  for (const [rel, v] of local) { const r = remote.get(rel); if (!r || r.hash !== v.hash) send.push(rel); }
  return send.sort();
}

const run = (cmd, args, input) => new Promise((resolve) => {
  const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] }); let out = '', err = '';
  p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d));
  p.on('close', (code) => resolve({ code, out, err })); p.on('error', (e) => resolve({ code: -1, out, err: e.message }));
  p.stdin.on('error', () => {}); p.stdin.end(input ?? '');
});
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export async function archive({ src, host = DEFAULT_HOST, dest = DEFAULT_DEST, dryRun = false, log = () => {}, beforeSend = null }) {
  const files = listFiles(src);
  const local = new Map();
  for (const rel of files) { const p = join(src, rel); const st = statSync(p); local.set(rel, { hash: await sha256File(p), size: st.size, mtimeMs: st.mtimeMs }); }
  const ssh = (cmd, input) => run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host, cmd], input);
  const rm = await ssh(`mkdir -p ${shq(dest)} && chmod 700 ${shq(dest)} && cat ${shq(dest)}/MANIFEST.tsv 2>/dev/null; true`);
  if (rm.code !== 0) { log(`NAS unreachable (${rm.err.trim().slice(0, 120)}); will retry at the next run`); return { ok: false, code: 3, reason: 'unreachable' }; }
  const remote = parseManifest(rm.out);
  const send = diffManifest(local, remote);
  if (beforeSend) await beforeSend({ send });
  log(`local files ${local.size}, on NAS ${remote.size}, to send ${send.length}`);
  if (!send.length || dryRun) return { ok: true, code: 0, sent: 0, wouldSend: send.length, files: send };
  // tar over ssh: BOTH ends must succeed
  const tar = spawn('tar', ['-cf', '-', '-C', src, '-T', '-'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, COPYFILE_DISABLE: '1' } });   // COPYFILE_DISABLE: no '._name' AppleDouble twins (found 12 Dec 2026: it doubled the file count)
  const rx = spawn('ssh', ['-o', 'BatchMode=yes', host, `umask 077 && tar -xf - -C ${shq(dest)} --no-same-owner`], { stdio: ['pipe', 'pipe', 'pipe'] });
  tar.stdout.pipe(rx.stdin); tar.stdin.end(send.join('\n') + '\n');
  let terr = '', rerr = ''; tar.stderr.on('data', (d) => (terr += d)); rx.stderr.on('data', (d) => (rerr += d));
  const [tc, rc] = await Promise.all([new Promise((r) => tar.on('close', r)), new Promise((r) => rx.on('close', r))]);
  if (tc !== 0 || rc !== 0) { log(`transfer failed (tar ${tc}, remote ${rc}): ${(terr + rerr).trim().slice(0, 200)}`); return { ok: false, code: 1, reason: 'transfer' }; }
  // a file that grew while we were copying it (the LIVE session's transcript) cannot match its earlier hash: leave it out of verification and
  // the manifest, so the next run (the SessionEnd hook) sends the final version. Everything else must still verify.
  const inFlux = send.filter((rel) => { try { const st = statSync(join(src, rel)); return st.size !== local.get(rel).size || st.mtimeMs !== local.get(rel).mtimeMs; } catch { return true; } });
  if (inFlux.length) log(`${inFlux.length} file(s) changed while being copied (a live session): will be re-sent at the next run`);
  const stable = send.filter((rel) => !inFlux.includes(rel));
  const check = stable.map((rel) => `${local.get(rel).hash}  ${rel}`).join('\n') + '\n';
  const v = stable.length ? await ssh(`cd ${shq(dest)} && sha256sum -c --quiet -`, check) : { code: 0, out: '', err: '' };
  if (v.code !== 0) { log(`verification FAILED on the NAS: ${(v.out + v.err).trim().slice(0, 300)}`); return { ok: false, code: 1, reason: 'verify' }; }
  for (const rel of stable) remote.set(rel, local.get(rel));
  const w = await ssh(`cat > ${shq(dest)}/MANIFEST.tsv.new && mv ${shq(dest)}/MANIFEST.tsv.new ${shq(dest)}/MANIFEST.tsv && chmod 600 ${shq(dest)}/MANIFEST.tsv`, serializeManifest(remote));
  if (w.code !== 0) { log(`could not write the manifest: ${w.err.trim().slice(0, 150)}`); return { ok: false, code: 1, reason: 'manifest' }; }
  const bytes = stable.reduce((s, rel) => s + local.get(rel).size, 0);
  log(`sent ${stable.length} file(s), ${(bytes / 1048576).toFixed(1)} MB, all verified by SHA-256 on the NAS${inFlux.length ? `; ${inFlux.length} still changing, left for the next run` : ''}`);
  return { ok: true, code: 0, sent: stable.length, bytes, files: stable, inFlux };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = process.argv.slice(2); const flag = (n) => a.includes(n); const val = (n, d) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : d; };
  const quiet = flag('--quiet');
  const log = (m) => { if (!quiet || /fail|unreachable|sent/i.test(m)) console.log(`[${new Date().toISOString()}] archive-cc-transcripts: ${m}`); };
  archive({ src: val('--src', join(homedir(), '.claude', 'projects')), host: val('--host', DEFAULT_HOST), dest: val('--dest', DEFAULT_DEST), dryRun: flag('--dry-run'), log })
    .then((r) => process.exit(r.code)).catch((e) => { console.error('archive-cc-transcripts crashed:', e.message); process.exit(2); });
}
