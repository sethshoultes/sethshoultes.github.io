#!/bin/bash
# sethshoultes.github.io#135: the twice-weekly blog post, run from launchd on Seth's Mac.
# launchd runs this Tue and Fri at 07:00 local (= 09:00 ET, the old Actions slot;
# herdos's com.sethshoultes.herdos-daily-blog, herdos#4480). Every word is written by `claude -p` on the signed-in
# Claude subscription: no Anthropic API key anywhere. The featured image is Higgsfield in the browser first (no key:
# herdos's verified request to the swu-browser pane), then OPENAI_API_KEY, then OPENROUTER_API_KEY (#347, #349; both
# from ~/.config/dev-secrets/secrets.env), and RESEND_API_KEY for the failure email.
# The idea source is the local ~/brain clone (post-warehouse), not a token.
#
# ops/run-from-main.sh runs it from a fresh worktree of origin/main (it never touches a pane's checkout,
# and no sweep can leave launchd pointing at a missing file), then this pushes the commit to main.
# Whole body is one { ... } block so bash reads it all before running any of it (same reason as
# ops/li-share-run.sh).
{
set -u
export PATH="/Users/sethshoultes/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH"
mkdir -p "$HOME/Library/Logs"
cd "$(dirname "$0")/.." || exit 1

# Take only the two keys the job needs from secrets.env. The file also exports a dead
# ANTHROPIC_API_KEY that would beat the subscription login, so nothing else is sourced and
# every ANTHROPIC_* variable is unset before any claude -p call.
eval "$(bash -c 'set -a; . "$HOME/.config/dev-secrets/secrets.env"; set +a; printf "export OPENAI_API_KEY=%q OPENROUTER_API_KEY=%q RESEND_API_KEY=%q CLOUDFLARE_ANALYTICS_API_TOKEN=%q" "$OPENAI_API_KEY" "$OPENROUTER_API_KEY" "$RESEND_API_KEY" "$CLOUDFLARE_API_TOKEN_PERSONAL"')"
for v in $(env | grep -o '^ANTHROPIC_[A-Z_]*'); do unset "$v"; done
export BRAIN_DIR="$HOME/brain" NOTIFY_EMAIL="seth@caseproof.com" NOTIFY_FROM="noreply@sethshoultes.com"

# herdos#4731: the Claude accounts already signed in on this Mac, in the order the job tries them. The first that
# answers a one-word check writes the post; one that hits its limit mid-run hands over to the next. None answering
# fails the run, which emails Seth. Only names and config dirs: the logins stay in each dir.
export DAILY_BLOG_CLAUDE_ACCOUNTS="default $HOME/.claude-duet-browser $HOME/.claude-foo-browser $HOME/.claude-opal-browser $HOME/.claude-mythos"

# ai-with-me-dev#383: on Tuesdays, the content flywheel's weekly read runs first. It writes the week's numbers per post
# to ~/brain/flywheel/ and adds follow-up ideas for the most read posts to the post warehouse, which this run then
# reads. It also writes the same week to AI With Me memory through ai-with-me-dev's bin/flywheel.py. A failed read
# is logged and never stops the post.
if [ "$(date +%u)" = 2 ]; then
  python3 scripts/flywheel_read.py || echo "[warn] flywheel read failed; posting anyway" >&2
fi

python3 scripts/daily_blog.py
exit $?
}
