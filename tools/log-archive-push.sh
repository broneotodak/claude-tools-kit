#!/bin/bash
# log-archive-push — copy EdgeXpert's records and logs to the NAS (Neo, 7 Dec 2026: "why are we not saving it directly into our NAS?").
# Over ssh with `cat`, never a mount (the NAS is never mounted). Every file is verified by sha256 on the far side before it is
# moved into place; nothing on the NAS is ever overwritten with a smaller/different file except the live journal day (overwrite).
#
#   log-archive-push.sh journal   hourly : outbound journal files (today + yesterday)         -> edgexpert-logs/journal/
#   log-archive-push.sh sitilogs  daily  : Siti's four log files, compressed snapshot of the day -> edgexpert-logs/siti-logs/
#   log-archive-push.sh archives  daily  : every rotated archive in ~/log-archive/pm2 not yet there -> edgexpert-logs/pm2/
# Cron (neo, EdgeXpert):
#   5 * * * *   flock -n /tmp/lap-journal.lock  /home/neo/claude-tools-kit/tools/log-archive-push.sh journal  >> /home/neo/log-archive/push.log 2>&1
#   25 4 * * *  flock -n /tmp/lap-daily.lock    /home/neo/claude-tools-kit/tools/log-archive-push.sh sitilogs >> /home/neo/log-archive/push.log 2>&1
#   40 4 * * *  flock -n /tmp/lap-daily.lock    /home/neo/claude-tools-kit/tools/log-archive-push.sh archives >> /home/neo/log-archive/push.log 2>&1
set -u
NAS="${LAP_NAS:-Neo@100.85.18.97}"
BASE="${LAP_BASE:-backups/edgexpert-logs}"          # relative to the NAS home (/volume1/homes/Neo)
JDIR="${LAP_JOURNAL_DIR:-/home/neo/naca/siti/outbound-journal}"
ARCH="${LAP_ARCHIVE_DIR:-/home/neo/log-archive/pm2}"
PM2LOGS="${LAP_PM2_LOGS:-/home/neo/.pm2/logs}"
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15 "$NAS")
fail=0
say() { echo "$(date -u +%FT%TZ) [log-archive-push] $*"; }

# push <local file> <remote subdir> <remote name> <overwrite: 1|0>
push() {
  local src="$1" sub="$2" name="$3" over="${4:-0}"
  local lsum lsize rsum rsize
  [ -f "$src" ] || return 0
  lsize=$(stat -c %s "$src"); lsum=$(sha256sum "$src" | cut -d' ' -f1)
  rsize=$("${SSH[@]}" "mkdir -p '$BASE/$sub' && stat -c %s '$BASE/$sub/$name' 2>/dev/null || echo -1") || { say "FAIL ssh ($name)"; fail=1; return 1; }
  if [ "$over" = 0 ] && [ "$rsize" = "$lsize" ]; then return 0; fi          # already there, same size
  if [ "$over" = 1 ] && [ "$rsize" = "$lsize" ]; then
    rsum=$("${SSH[@]}" "sha256sum '$BASE/$sub/$name' | cut -d' ' -f1") || true
    [ "$rsum" = "$lsum" ] && return 0
  fi
  if ! cat "$src" | "${SSH[@]}" "cat > '$BASE/$sub/$name.part'"; then say "FAIL upload $name"; fail=1; return 1; fi
  rsum=$("${SSH[@]}" "sha256sum '$BASE/$sub/$name.part' | cut -d' ' -f1") || true
  if [ "$rsum" != "$lsum" ]; then say "FAIL checksum $name (local $lsum remote ${rsum:-none})"; "${SSH[@]}" "rm -f '$BASE/$sub/$name.part'" || true; fail=1; return 1; fi
  "${SSH[@]}" "mv -f '$BASE/$sub/$name.part' '$BASE/$sub/$name'" || { say "FAIL move $name"; fail=1; return 1; }
  say "pushed $sub/$name ($lsize bytes, sha256 ok)"
}

case "${1:-}" in
  journal)
    for f in $(ls -1 "$JDIR"/journal-*.ndjson "$JDIR"/dead-letter.ndjson 2>/dev/null | tail -3); do push "$f" journal "$(basename "$f")" 1; done;;
  sitilogs)
    d=$(date +%Y%m%d); tmp=$(mktemp -d)
    for n in siti-ingest-out siti-ingest-error siti-router-out siti-router-error; do
      [ -f "$PM2LOGS/$n.log" ] && zstd -q -c "$PM2LOGS/$n.log" > "$tmp/$n-$d.log.zst" && push "$tmp/$n-$d.log.zst" siti-logs "$n-$d.log.zst" 0
    done; rm -rf "$tmp";;
  archives)
    for f in "$ARCH"/*.zst; do [ -f "$f" ] && push "$f" pm2 "$(basename "$f")" 0; done;;
  *) echo "usage: $0 journal|sitilogs|archives"; exit 2;;
esac
[ "$fail" = 0 ] && say "$1 ok" || { say "$1 had failures"; exit 1; }
