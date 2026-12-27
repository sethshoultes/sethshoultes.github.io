#!/bin/bash
# sethshoultes.github.io#70: share each new sethshoultes.com post on Seth's own LinkedIn.
# A failed run reports on issue #389, reopens it if it was closed, and sends the lead one channel line (#389: the
# 12-15 to 12-22 failures went to #70, which was closed, so nobody saw them).
# launchd runs this once a day at 09:30 local (ops/com.sethshoultes.seth-li-share.plist), kept
# >=1h clear of caseproofagent/memberpress-ai-cast#151's 07:15/11:30/15:45 slots, since both read
# the same ~/.config/dev-secrets/seth-linkedin/secrets.env that cast#153's sign-in script writes.
# This script never signs Seth in and never writes that file; it only reads it.
#
# ops/run-from-main.sh runs it from a fresh worktree of origin/main, so it never touches a pane's
# checkout. The dedup log (data/li-shared.log) is copied in before the run and back out after, into
# $STATE outside the worktree, the same way caseproofagent/memberpress-ai-cast's ops/x-schedule-run.sh keeps
# data/x-posts.log — a lost or pruned worktree must not re-share everything.
#
# The whole body is one { ... } block so bash reads it all before running any of it (the byte-
# offset bug that silently skipped a step after `git checkout` replaced this very file under a
# running bash process: caseproofagent/opal#72).
{
set -u
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
PY=${LI_SHARE_PYTHON:-python3}   # the test sets these two; launchd never does
GH=${LI_SHARE_GH:-gh}
STATE="$HOME/.local/share/seth-li-share"
mkdir -p "$STATE"
cd "$(dirname "$0")/.." || exit 1
[ -f "$STATE/li-shared.log" ] && cp -p "$STATE/li-shared.log" data/li-shared.log

"$PY" scripts/linkedin_share.py --live 2>&1 | tee "$STATE/last-run.log"
rc=${PIPESTATUS[0]}

[ -f data/li-shared.log ] && cp -p data/li-shared.log "$STATE/li-shared.log"

REPORT_ISSUE=389   # closed while the share works; a failure reopens it, so it is never reported on a closed issue
if [ "$rc" -ne 0 ]; then
  when=$(date -u +%FT%TZ)
  "$GH" issue comment "$REPORT_ISSUE" -R sethshoultes/sethshoultes.github.io --body "Scheduled LinkedIn share failed (exit $rc) at $when on the Mac launchd job. Not retrying; tomorrow's run picks up the same unshared post. Log: $(tail -3 "$STATE/last-run.log")

— seth-li-share (launchd)" || echo "li-share: could not comment on #$REPORT_ISSUE" >&2
  "$GH" issue reopen "$REPORT_ISSUE" -R sethshoultes/sethshoultes.github.io >/dev/null 2>&1 \
    || echo "li-share: could not reopen #$REPORT_ISSUE" >&2   # already open is a success
  # One line to the lead on the channel, so a miss is seen the same day (the herdos#5158 board's rule).
  CH="$HOME/projects/herdos/ops/channel-append.sh"
  [ -x "$CH" ] && HERDOS_WATCHERS="$HOME/.local/share/herdos" "$CH" seth-li-share \
    "@lead Seth's daily LinkedIn share failed (exit $rc) at $when; details on sethshoultes/sethshoultes.github.io#$REPORT_ISSUE." >/dev/null 2>&1 \
    || echo "li-share: could not post the channel line" >&2
fi
exit "$rc"
}
