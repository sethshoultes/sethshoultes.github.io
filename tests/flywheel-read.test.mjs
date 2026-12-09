// The content flywheel's weekly read (scripts/flywheel_read.py, ai-with-me-dev#383). Python runs the real script with
// Cloudflare's API and `claude -p` stubbed, in a temp folder holding the posts and the brain, so nothing leaves the
// machine. The last check closes the loop: the daily blog's own warehouse pick takes the read's newest idea.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DRIVER = `
import importlib.util, io, json, sys, urllib.error, urllib.request
from pathlib import Path
mode, work = sys.argv[1], Path(sys.argv[2])
sys.path.insert(0, "scripts")
spec = importlib.util.spec_from_file_location("fw", "scripts/flywheel_read.py")
fw = importlib.util.module_from_spec(spec); spec.loader.exec_module(fw)
fw.db.POSTS_DIR = work / "_posts"
asked = []
def fake_claude(prompt, system=None):
    asked.append(prompt[:200])
    if mode == "bad-idea":
        return "no json here"
    n = len(asked)
    return json.dumps({"slug": f"follow-up-{n}", "title": f"Follow up {n}", "claim": f"Claim {n}.",
                       "material": ["a fact from the post"], "angles": ["one", "two"]})
fw.db.ask_claude = fake_claude
WEEK = {"/blog/alpha": (40, 30), "/blog/beta": (20, 18), "/blog/gamma": (5, 5), "/": (90, 60)}
def fake_open(req, timeout):
    if mode == "cf-down":
        raise urllib.error.HTTPError(req.full_url, 403, "Forbidden", {}, io.BytesIO(b"{}"))
    if "accounts?" in req.full_url:
        return io.BytesIO(json.dumps({"result": [{"id": "other"}, {"id": "mine"}]}).encode())
    body = json.loads(req.data)
    if body["variables"]["a"] != "mine":
        return io.BytesIO(json.dumps({"errors": [{"message": "no access"}]}).encode())
    this_week = body["variables"]["e"].startswith(str(fw.date.today()))
    paths = [{"count": l, "sum": {"visits": v}, "dimensions": {"requestPath": p}} for p, (l, v) in WEEK.items()] if this_week \\
        else [{"count": 9, "sum": {"visits": 7}, "dimensions": {"requestPath": "/blog/alpha"}}]
    refs = [{"count": 50, "dimensions": {"refererHost": "linkedin.com"}}, {"count": 30, "dimensions": {"refererHost": ""}}]
    return io.BytesIO(json.dumps({"data": {"viewer": {"accounts": [{"paths": paths, "refs": refs}]}}}).encode())
urllib.request.urlopen = fake_open
rc = fw.main()
pick = fw.db.pick_warehouse_idea()
print(json.dumps({"rc": rc, "asked": len(asked), "pick": pick and pick["slug"]}))
`;

// A stand-in for ai-with-me-dev's bin/flywheel.py: logs its argv as one JSON line, exits 0 (or 1 with a stderr line).
const FAKE_CLI = (log, fail) => `import json, sys
open(${JSON.stringify(log)}, "a").write(json.dumps(sys.argv[1:]) + "\\n")
if ${fail ? 'True' : 'False'}:
    print("run flywheel.py connect first", file=sys.stderr)
    sys.exit(1)
`;

function run(mode, { followedUp = false, memory = 'ok', dry = false, top = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'flywheel-'));
  try {
    const posts = join(dir, '_posts'), wh = join(dir, 'brain', 'post-warehouse');
    mkdirSync(posts); mkdirSync(wh, { recursive: true });
    for (const s of ['alpha', 'beta', 'gamma']) {
      writeFileSync(join(posts, `2026-12-0${s.length}-${s}.html`), `---\ntitle: "${s}"\ndate: 2026-12-01\n---\n\n<p>Body of ${s}.</p>\n`);
    }
    writeFileSync(join(wh, 'older-idea.md'), '---\nslug: older-idea\nstatus: idea\ndate_added: 2026-01-01\n---\n\n## Claim\n\nAn old idea.\n');
    if (followedUp) {
      writeFileSync(join(wh, 'already.md'), '---\nslug: already\nstatus: published\ndate_added: 2026-11-01\nsource: flywheel\npredecessor: alpha\n---\n\n## Claim\n\nDone before.\n');
    }
    const log = join(dir, 'memory.log'), cli = join(dir, 'flywheel-fake.py');
    writeFileSync(cli, FAKE_CLI(log, memory === 'fail'));
    const r = spawnSync('python3', ['-I', '-c', DRIVER, mode, dir], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: process.env.HOME, BRAIN_DIR: join(dir, 'brain'), REPO_ROOT: dir,
             CLOUDFLARE_ANALYTICS_API_TOKEN: mode === 'no-token' ? '' : 'cf-test',
             FLYWHEEL_PY: memory === 'missing' ? join(dir, 'nope.py') : cli,
             ...(dry ? { DRY_RUN: '1' } : {}), ...(top ? { FLYWHEEL_MEMORY_POSTS: String(top) } : {}) },
    });
    assert.equal(r.status, 0, r.stderr);
    const res = JSON.parse(r.stdout.trim().split('\n').pop());
    const fwDir = join(dir, 'brain', 'flywheel');
    const notes = existsSync(fwDir) ? readdirSync(fwDir) : [];
    const note = notes.length ? readFileSync(join(fwDir, notes[0]), 'utf8') : null;
    const ideas = readdirSync(wh).filter((f) => f.startsWith('follow-up')).map((f) => readFileSync(join(wh, f), 'utf8'));
    const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    return { ...res, note, ideas, calls, stdout: r.stdout, stderr: r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the read writes the week per post, newest first by visits, with the week before and where readers came from', () => {
  const { rc, note } = run('ok');
  assert.equal(rc, 0);
  assert.match(note, /Blog visits this week: 53\. Posts read: 3\./, 'the home page is not a post');
  assert.match(note, /\| \/blog\/alpha \| 30 \| 40 \| 7 \|\n\| \/blog\/beta \| 18 \| 20 \| 0 \|\n\| \/blog\/gamma \| 5 \| 5 \| 0 \|/);
  assert.match(note, /linkedin\.com 50, \(direct\) 30/);
  assert.doesNotMatch(note, /cf-test/, 'the token never reaches the note');
});

test('the top two posts each get one follow-up idea in the warehouse, and the daily blog picks it next', () => {
  const { asked, ideas, pick, note } = run('ok');
  assert.equal(asked, 2);
  assert.equal(ideas.length, 2);
  for (const idea of ideas) {
    assert.match(idea, /^status: idea$/m);
    assert.match(idea, /^source: flywheel$/m);
    assert.match(idea, /^## Claim\n\nClaim \d\./m);
  }
  assert.ok(ideas.some((i) => /^predecessor: alpha$/m.test(i)) && ideas.some((i) => /^predecessor: beta$/m.test(i)));
  assert.match(pick, /^follow-up-\d$/, 'the newest warehouse idea is the read\'s, not the older backlog one');
  assert.match(note, /follow-up-1 \(after \/blog\/alpha\): Claim 1\./);
});

test('a post that already has a flywheel follow-up is skipped for the next one', () => {
  const { ideas } = run('ok', { followedUp: true });
  assert.equal(ideas.length, 2);
  assert.ok(!ideas.some((i) => /^predecessor: alpha$/m.test(i)));
  assert.ok(ideas.some((i) => /^predecessor: gamma$/m.test(i)));
});

test('an unusable idea from claude adds nothing to the warehouse, and the note says none', () => {
  const { rc, ideas, note, pick } = run('bad-idea');
  assert.equal(rc, 0);
  assert.equal(ideas.length, 0);
  assert.match(note, /Follow-up ideas added to the post warehouse:\n- none/);
  assert.equal(pick, 'older-idea');
});

test('numbers that cannot be read stop the read before anything is written', () => {
  for (const mode of ['cf-down', 'no-token']) {
    const { rc, note, ideas, asked } = run(mode);
    assert.equal(rc, 1, mode);
    assert.equal(note, null, `${mode}: no note`);
    assert.equal(ideas.length, 0);
    assert.equal(asked, 0, `${mode}: claude is never asked`);
  }
});

test('memory: worked is called for the top posts with the path readers used, the title and the visits, never clicks or replies', () => {
  const { calls, stdout } = run('ok');
  const worked = calls.filter((c) => c[0] === 'worked');
  assert.deepEqual(worked, [
    ['worked', 'https://sethshoultes.com/blog/alpha', '--title', 'alpha', '--views', '30'],
    ['worked', 'https://sethshoultes.com/blog/beta', '--title', 'beta', '--views', '18'],
    ['worked', 'https://sethshoultes.com/blog/gamma', '--title', 'gamma', '--views', '5'],
  ]);
  assert.ok(!calls.flat().some((a) => a === '--clicks' || a === '--replies'));
  assert.match(stdout, /\[done\] flywheel: 5 memory note\(s\) written/);
  assert.equal(run('ok', { top: 1 }).calls.filter((c) => c[0] === 'worked').length, 1);
});

test('memory: idea add is called once per warehouse idea with the why and the from', () => {
  const { calls } = run('ok');
  const adds = calls.filter((c) => c[0] === 'idea');
  assert.equal(adds.length, 2);
  const today = new Date().toLocaleDateString('en-CA');
  for (const [i, slug] of [[1, 'alpha'], [2, 'beta']]) {
    assert.deepEqual(adds[i - 1], ['idea', 'add', `Follow up ${i}`,
      '--why', `a follow-up to /blog/${slug}, one of the most read posts the week of ${today}`,
      '--from', `https://sethshoultes.com/blog/${slug}/`]);
  }
});

test('memory: DRY_RUN calls nothing', () => {
  assert.equal(run('ok', { dry: true }).calls.length, 0);
});

test('memory: a failing flywheel.py leaves exit 0, the note and the warehouse files, and warns', () => {
  const { rc, note, ideas, stdout } = run('ok', { memory: 'fail' });
  assert.equal(rc, 0);
  assert.ok(note);
  assert.equal(ideas.length, 2);
  assert.match(stdout, /\[warn\] flywheel: memory worked: run flywheel\.py connect first/);
  assert.match(stdout, /0 memory note\(s\) written/);
});

test('memory: a missing FLYWHEEL_PY warns and skips, the read still succeeds', () => {
  const { rc, note, calls, stdout } = run('ok', { memory: 'missing' });
  assert.equal(rc, 0);
  assert.ok(note);
  assert.equal(calls.length, 0);
  assert.match(stdout, /\[warn\] flywheel: no .*nope\.py; memory skipped/);
});
