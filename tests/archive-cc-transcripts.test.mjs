import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listFiles, parseManifest, serializeManifest, diffManifest, archive } from '../tools/archive-cc-transcripts.mjs';

const H = 'a'.repeat(64), H2 = 'b'.repeat(64);

test('manifest round trip and diff: only new or changed files are sent, nothing is ever deleted', () => {
  const remote = parseManifest(`${H}\t5\tp/a.jsonl\n${H}\t5\tp/b.jsonl\nnot a line\n`);
  assert.equal(remote.size, 2);
  const local = new Map([['p/a.jsonl', { hash: H, size: 5 }], ['p/b.jsonl', { hash: H2, size: 9 }], ['p/c.jsonl', { hash: H, size: 1 }]]);
  assert.deepEqual(diffManifest(local, remote), ['p/b.jsonl', 'p/c.jsonl']);                 // b changed, c is new, a unchanged
  const gone = new Map([['p/a.jsonl', { hash: H, size: 5 }]]);                                 // a local file disappears (Claude's 30-day cleanup)
  assert.deepEqual(diffManifest(gone, remote), []);                                            // ...and nothing is asked of the NAS copy
  assert.deepEqual([...parseManifest(serializeManifest(local)).keys()].sort(), ['p/a.jsonl', 'p/b.jsonl', 'p/c.jsonl']);
});

// --- end to end with an ssh shim that "connects" to a local folder (no real NAS needed)
const base = mkdtempSync(join(tmpdir(), 'arc-')); const bin = join(base, 'bin'); mkdirSync(bin);
writeFileSync(join(bin, 'ssh'), `#!/bin/bash
args=("$@"); i=0
while [ "\${args[$i]}" = "-o" ]; do i=$((i+2)); done
host="\${args[$i]}"; i=$((i+1)); cmd="\${args[@]:$i}"
[ "$host" = "down-host" ] && { echo "ssh: connect timed out" >&2; exit 255; }
exec bash -c "$cmd"
`); chmodSync(join(bin, 'ssh'), 0o755);
writeFileSync(join(bin, 'sha256sum'), `#!/bin/bash
if [[ " $* " == *" -c "* ]]; then out=$(shasum -a 256 -c - 2>&1); rc=$?; echo "$out" | grep -v ': OK$'; exit $rc; else shasum -a 256 "$@"; fi
`); chmodSync(join(bin, 'sha256sum'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

function makeSrc() {
  const src = join(base, 'src-' + Math.random().toString(16).slice(2)); mkdirSync(join(src, '-Users-x', 'sess-1', 'tool-results'), { recursive: true });
  writeFileSync(join(src, '-Users-x', 'aaa.jsonl'), '{"type":"user","text":"hello"}\n');
  writeFileSync(join(src, '-Users-x', 'bbb ccc.jsonl'), '{"type":"assistant","text":"hi"}\n');          // a space in the name
  writeFileSync(join(src, '-Users-x', 'sess-1', 'tool-results', 'out.txt'), 'x'.repeat(5000));
  return src;
}

test('backfill sends everything, verified; a second run sends nothing; a grown file and a new file are re-sent', async () => {
  const src = makeSrc(), dest = join(base, 'nas-' + Math.random().toString(16).slice(2), 'projects'); const logs = [];
  const r1 = await archive({ src, host: 'fake', dest, log: (m) => logs.push(m) });
  assert.equal(r1.ok, true, JSON.stringify(logs)); assert.equal(r1.sent, 3);
  assert.equal(readFileSync(join(dest, '-Users-x', 'bbb ccc.jsonl'), 'utf8'), '{"type":"assistant","text":"hi"}\n');
  assert.ok(existsSync(join(dest, 'MANIFEST.tsv'))); assert.equal((statSync(dest).mode & 0o777).toString(8), '700');
  const r2 = await archive({ src, host: 'fake', dest }); assert.equal(r2.ok, true); assert.equal(r2.sent, 0);
  writeFileSync(join(src, '-Users-x', 'aaa.jsonl'), '{"type":"user","text":"hello"}\n{"type":"assistant","text":"more"}\n');
  writeFileSync(join(src, '-Users-x', 'new.jsonl'), '{}\n');
  const r3 = await archive({ src, host: 'fake', dest }); assert.equal(r3.sent, 2);
  assert.equal(readFileSync(join(dest, '-Users-x', 'aaa.jsonl'), 'utf8').split('\n').length, 3);
});
test('deleting local files (Claude\'s cleanup) never deletes the NAS copy', async () => {
  const src = makeSrc(), dest = join(base, 'nas-' + Math.random().toString(16).slice(2), 'projects');
  await archive({ src, host: 'fake', dest });
  const { rmSync } = await import('node:fs'); rmSync(join(src, '-Users-x', 'aaa.jsonl'));
  const r = await archive({ src, host: 'fake', dest }); assert.equal(r.ok, true); assert.equal(r.sent, 0);
  assert.ok(existsSync(join(dest, '-Users-x', 'aaa.jsonl')), 'the NAS copy must survive');
});
test('NAS unreachable: exit code 3 and nothing is lost (the next run sends it)', async () => {
  const src = makeSrc(), dest = join(base, 'nas-' + Math.random().toString(16).slice(2), 'projects');
  const r = await archive({ src, host: 'down-host', dest }); assert.equal(r.ok, false); assert.equal(r.code, 3);
  const r2 = await archive({ src, host: 'fake', dest }); assert.equal(r2.ok, true); assert.equal(r2.sent, 3);
});
test('dry run reports what it would send and sends nothing', async () => {
  const src = makeSrc(), dest = join(base, 'nas-' + Math.random().toString(16).slice(2), 'projects');
  const r = await archive({ src, host: 'fake', dest, dryRun: true }); assert.equal(r.ok, true); assert.equal(r.wouldSend, 3); assert.ok(!existsSync(join(dest, 'MANIFEST.tsv')));
});
test('listFiles skips names that would break the list (newline) and returns sorted relative paths', () => {
  const d = mkdtempSync(join(tmpdir(), 'lf-')); writeFileSync(join(d, 'b.jsonl'), ''); writeFileSync(join(d, 'a.jsonl'), '');
  assert.deepEqual(listFiles(d), ['a.jsonl', 'b.jsonl']);
});

test('a file that grows while it is being copied (the live session) does not fail the run and is re-sent next time', async () => {
  const src = makeSrc(), dest = join(base, 'nas-' + Math.random().toString(16).slice(2), 'projects'); const logs = [];
  const r1 = await archive({ src, host: 'fake', dest, log: (m) => logs.push(m), beforeSend: async () => { writeFileSync(join(src, '-Users-x', 'aaa.jsonl'), '{"type":"user","text":"hello"}\n{"more":"growing"}\n'); } });
  assert.equal(r1.ok, true, JSON.stringify(logs)); assert.equal(r1.sent, 2); assert.deepEqual(r1.inFlux, ['-Users-x/aaa.jsonl']);
  assert.ok(logs.some((m) => /changed while being copied/.test(m)));
  const r2 = await archive({ src, host: 'fake', dest }); assert.equal(r2.sent, 1);                     // the final version goes at the next run
  assert.equal(readFileSync(join(dest, '-Users-x', 'aaa.jsonl'), 'utf8').split('\n').length, 3);
  const r3 = await archive({ src, host: 'fake', dest }); assert.equal(r3.sent, 0);
});
test('the tar side is told not to create Mac "._" twin files', async () => {
  const code = readFileSync(new URL('../tools/archive-cc-transcripts.mjs', import.meta.url), 'utf8');
  assert.match(code, /COPYFILE_DISABLE: '1'/);
});
