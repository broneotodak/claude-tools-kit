#!/usr/bin/env node
// archive-cc-transcripts — keep EVERY raw coding-agent conversation (Neo's words and the answers) on the NAS.
//
// Why (Neo, 12 Dec 2026): "we need all the conversation, it's how I talk with you and all our works". Claude Code deletes its own transcript
// files after ~30 days, the brain keeps only ONE short summary per session, and Codex / Antigravity keep theirs only on the machine they ran on.
// This copies the raw files from this Mac AND from the fleet machines to the NAS, verified by SHA-256 on the NAS side. Nothing is ever deleted
// on the NAS: a file that grew is re-sent. Remote machines are PULLED through this Mac (the fleet never gets NAS credentials).
//
//   node tools/archive-cc-transcripts.mjs [--only <source-name>] [--list] [--dry-run] [--quiet] [--host nas-remote] [--dest-root <dir on NAS>]
//
// Runs from the SessionEnd hook (so every Mac session is archived when it closes, together with whatever the other machines hold) and by hand.
// A machine that is unreachable is skipped and caught up at the next run. Files on the NAS are mode 600 in 700 folders.
import { createReadStream, readdirSync, statSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative, sep } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';

export const DEFAULT_HOST = 'nas-remote';
export const DEFAULT_ROOT = '/volume1/homes/Neo/cc-transcripts';
export const DEFAULT_DEST = `${DEFAULT_ROOT}/neo-mbp/projects`;      // kept for the original single-source call

// Where conversations live. `host: null` = this Mac. `base` may start with ~/ (expanded on the machine that holds it).
export const SOURCES = [
  { name: 'neo-mbp/projects',          host: null,                  base: '~/.claude/projects' },                       // Claude Code on the Mac (+ its auto-memory notes)
  { name: 'neo-mbp/codex-sessions',    host: null,                  base: '~/.codex/sessions' },                        // Codex on the Mac (2.6 GB at 12 Dec)
  { name: 'neo-mbp/codex-index',       host: null,                  base: '~/.codex', include: ['session_index.jsonl'] },
  { name: 'neo-mbp/antigravity',       host: null,                  base: '~/.gemini/antigravity-cli/conversations' },  // Antigravity (agy) on the Mac
  { name: 'neo-mbp/qcode-runs',        host: null,                  base: '~/.qcode/runs' },
  { name: 'edge/projects',             host: 'edge',                base: '~/.claude/projects' },                       // EdgeXpert: Claude (hands jobs + sessions)
  { name: 'edge/codex-sessions',       host: 'edge',                base: '~/.codex/sessions' },
  { name: 'tr-office/projects',        host: 'tr-office',           base: '~/.claude/projects' },
  { name: 'tr-office/codex-sessions',  host: 'tr-office',           base: '~/.codex/sessions' },
  { name: 'tr-office/antigravity',     host: 'tr-office',           base: '~/.gemini/antigravity-cli/conversations' },
  { name: 'nas/projects',              host: 'nas-remote',          base: '/volume1/homes/Neo/.claude/projects' },      // the NAS's own Claude sessions
  { name: 'bandung/projects',          host: 'neo@100.93.60.28',    base: '~/.claude/projects' },
];

const expand = (p) => (p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
/** A path for a remote shell: keeps a leading ~/ working ($HOME) and quotes the rest. */
export const remotePath = (p) => (p.startsWith('~/') ? `"$HOME"/${shq(p.slice(2))}` : shq(p));

/** Walk a folder, returning relative paths of regular files. Rejects names that would break a line-based list. */
export function listFiles(root, include = null) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) { const rel = relative(root, p).split(sep).join('/'); if (!/[\n\r\t]/.test(rel) && (!include || include.includes(rel))) out.push(rel); }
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

/** Files to send: present at the source and missing on the NAS, or with a different hash there. Never returns anything to delete. */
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
const sshArgs = (host, cmd) => ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host, cmd];

/** Portable remote listing: "hash<TAB>size<TAB>path" for every file under base (sha256sum + wc only). */
export const REMOTE_LIST_CMD = (base, include) =>
  `cd ${remotePath(base)} 2>/dev/null || exit 66; find . -type f ${include ? include.map((f) => `-path ${shq('./' + f)}`).join(' -o ') : ''} | sed 's#^\\./##' | while IFS= read -r f; do case "$f" in *'	'*) continue;; esac; printf '%s\\t%s\\t%s\\n' "$(sha256sum -- "$f" | cut -d' ' -f1)" "$(wc -c < "$f" | tr -d ' ')" "$f"; done`;

async function listSource(src, log) {
  const m = new Map();
  if (!src.host) {
    const base = expand(src.base);
    if (!existsSync(base)) return { ok: false, reason: 'missing', m };
    for (const rel of listFiles(base, src.include || null)) { const p = join(base, rel); const st = statSync(p); m.set(rel, { hash: await sha256File(p), size: st.size, mtimeMs: st.mtimeMs }); }
    return { ok: true, m };
  }
  const r = await run('ssh', sshArgs(src.host, REMOTE_LIST_CMD(src.base, src.include || null)));
  if (r.code === 255 || r.code === -1) return { ok: false, reason: 'unreachable', detail: r.err.trim().slice(0, 100), m };
  if (r.code === 66) return { ok: false, reason: 'missing', m };
  if (r.code !== 0) return { ok: false, reason: 'list-failed', detail: r.err.trim().slice(0, 100), m };
  for (const line of r.out.split('\n')) { const [hash, size, ...rest] = line.split('\t'); const rel = rest.join('\t'); if (/^[a-f0-9]{64}$/.test(hash) && rel) m.set(rel, { hash, size: Number(size) }); }
  return { ok: true, m };
}

/** Archive ONE source into <destRoot>/<name>/ on the NAS. Returns { ok, code, sent, ... }. */
export async function archiveSource({ source, host = DEFAULT_HOST, destRoot = DEFAULT_ROOT, dest = null, dryRun = false, log = () => {}, beforeSend = null }) {
  const name = source.name; const destDir = dest || `${destRoot}/${name}`;
  const ls = await listSource(source, log);
  if (!ls.ok) { log(`${name}: ${ls.reason === 'missing' ? 'nothing there (folder missing), skipped' : ls.reason === 'unreachable' ? `machine unreachable (${ls.detail}), will catch up next run` : `could not list (${ls.detail || ls.reason})`}`); return { ok: ls.reason === 'missing', code: ls.reason === 'unreachable' ? 3 : ls.reason === 'missing' ? 0 : 1, reason: ls.reason, sent: 0, name }; }
  const local = ls.m;
  const nas = (cmd, input) => run('ssh', sshArgs(host, cmd), input);
  const rm = await nas(`mkdir -p ${shq(destDir)} && chmod 700 ${shq(destDir)} && cat ${shq(destDir)}/MANIFEST.tsv 2>/dev/null; true`);
  if (rm.code !== 0) { log(`NAS unreachable (${rm.err.trim().slice(0, 120)}); will retry at the next run`); return { ok: false, code: 3, reason: 'nas-unreachable', sent: 0, name }; }
  const remote = parseManifest(rm.out);
  const send = diffManifest(local, remote);
  log(`${name}: ${local.size} files, ${remote.size} on NAS, to send ${send.length}`);
  if (beforeSend) await beforeSend({ send });
  if (!send.length || dryRun) return { ok: true, code: 0, sent: 0, wouldSend: send.length, files: send, name };
  // stream: tar at the source -> tar on the NAS. BOTH ends must succeed.
  const env = { ...process.env, COPYFILE_DISABLE: '1' };            // no '._name' AppleDouble twins from macOS tar
  const producer = source.host
    ? spawn('ssh', sshArgs(source.host, `tar -cf - -C ${remotePath(source.base)} -T -`), { stdio: ['pipe', 'pipe', 'pipe'] })
    : spawn('tar', ['-cf', '-', '-C', expand(source.base), '-T', '-'], { stdio: ['pipe', 'pipe', 'pipe'], env });
  const consumer = spawn('ssh', sshArgs(host, `umask 077 && tar -xf - -C ${shq(destDir)} --no-same-owner`), { stdio: ['pipe', 'pipe', 'pipe'] });
  producer.stdout.pipe(consumer.stdin); producer.stdin.end(send.map((rel) => (source.host ? './' + rel : rel)).join('\n') + '\n');   // './' keeps a name like -home-neo-x from being read as an option by GNU tar
  let perr = '', cerr = ''; producer.stderr.on('data', (d) => (perr += d)); consumer.stderr.on('data', (d) => (cerr += d));
  const [pc, cc] = await Promise.all([new Promise((r) => producer.on('close', r)), new Promise((r) => consumer.on('close', r))]);
  if (pc !== 0 || cc !== 0) { log(`${name}: transfer failed (source ${pc}, NAS ${cc}): ${(perr + cerr).trim().slice(0, 200)}`); return { ok: false, code: 1, reason: 'transfer', name }; }
  // verify on the NAS side by hash. A mismatch on a file that has CHANGED at the source since we listed it (a live session) is not an error:
  // it is left out of the manifest and re-sent at the next run.
  const check = send.map((rel) => `${local.get(rel).hash}  ${rel}`).join('\n') + '\n';
  const v = await nas(`cd ${shq(destDir)} && sha256sum -c -`, check);
  const bad = new Set((v.out.match(/^(.*): FAILED(?: open or read)?$/gm) || []).map((l) => l.replace(/: FAILED.*$/, '')));
  if (v.code !== 0 && !bad.size) { log(`${name}: verification could not run: ${(v.out + v.err).trim().slice(0, 200)}`); return { ok: false, code: 1, reason: 'verify', name }; }
  const inFlux = [];
  for (const rel of bad) {
    let now = null;
    if (!source.host) { try { now = await sha256File(join(expand(source.base), rel)); } catch { now = null; } }
    else { const r2 = await run('ssh', sshArgs(source.host, `cd ${remotePath(source.base)} && sha256sum -- ${shq(rel)} | cut -d' ' -f1`)); now = r2.code === 0 ? r2.out.trim() : null; }
    if (now !== local.get(rel).hash) inFlux.push(rel); else { log(`${name}: verification FAILED for ${rel} (source did not change): not recorded`); return { ok: false, code: 1, reason: 'verify', name }; }
  }
  if (inFlux.length) log(`${name}: ${inFlux.length} file(s) changed while being copied (a live session): will be re-sent at the next run`);
  const stable = send.filter((rel) => !inFlux.includes(rel));
  for (const rel of stable) remote.set(rel, { hash: local.get(rel).hash, size: local.get(rel).size });
  const w = await nas(`cat > ${shq(destDir)}/MANIFEST.tsv.new && mv ${shq(destDir)}/MANIFEST.tsv.new ${shq(destDir)}/MANIFEST.tsv && chmod 600 ${shq(destDir)}/MANIFEST.tsv`, serializeManifest(remote));
  if (w.code !== 0) { log(`${name}: could not write the manifest: ${w.err.trim().slice(0, 150)}`); return { ok: false, code: 1, reason: 'manifest', name }; }
  const bytes = stable.reduce((s, rel) => s + local.get(rel).size, 0);
  log(`${name}: sent ${stable.length} file(s), ${(bytes / 1048576).toFixed(1)} MB, all verified by SHA-256 on the NAS${inFlux.length ? `; ${inFlux.length} still changing, left for the next run` : ''}`);
  return { ok: true, code: 0, sent: stable.length, bytes, files: stable, inFlux, name };
}

/** Back-compatible single local source (the original call shape). */
export const archive = ({ src, host = DEFAULT_HOST, dest = DEFAULT_DEST, dryRun = false, log = () => {}, beforeSend = null }) =>
  archiveSource({ source: { name: 'single', host: null, base: src }, host, dest, dryRun, log, beforeSend });

/** Run every source (or one). Never stops at an unreachable machine. */
export async function archiveAll({ only = null, host = DEFAULT_HOST, destRoot = DEFAULT_ROOT, dryRun = false, log = () => {}, sources = SOURCES }) {
  const results = [];
  for (const source of sources.filter((s) => !only || s.name === only || s.name.startsWith(only + '/'))) results.push(await archiveSource({ source, host, destRoot, dryRun, log }));
  return results;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = process.argv.slice(2); const flag = (n) => a.includes(n); const val = (n, d) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : d; };
  const quiet = flag('--quiet');
  const log = (m) => { if (!quiet || /fail|unreachable|sent|changed/i.test(m)) console.log(`[${new Date().toISOString()}] archive-cc-transcripts: ${m}`); };
  if (flag('--list')) { for (const s of SOURCES) console.log(`${s.name.padEnd(28)} ${s.host || 'this Mac'}:${s.base}`); process.exit(0); }
  archiveAll({ only: val('--only', null), host: val('--host', DEFAULT_HOST), destRoot: val('--dest-root', DEFAULT_ROOT), dryRun: flag('--dry-run'), log })
    .then((rs) => { const failed = rs.filter((r) => !r.ok && r.code === 1).length; const unreachable = rs.filter((r) => r.code === 3).length; log(`done: ${rs.filter((r) => r.ok).length} ok, ${unreachable} unreachable (retry next run), ${failed} failed`); process.exit(failed ? 1 : unreachable ? 3 : 0); })
    .catch((e) => { console.error('archive-cc-transcripts crashed:', e.message); process.exit(2); });
}
