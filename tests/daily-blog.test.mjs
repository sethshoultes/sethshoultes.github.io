// The daily blog's featured image (scripts/daily_blog.py, #347, #349): Higgsfield in the browser first (herdos's
// verified request script, stubbed here), then OpenAI, then OpenRouter, each failure falling through in the same run.
// Python runs the real function with urlopen stubbed per host and the herdos request script replaced by a fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DRIVER = `
import base64, importlib.util, io, json, shutil, sys, urllib.error, urllib.request
from pathlib import Path
spec = importlib.util.spec_from_file_location("db", "scripts/daily_blog.py")
db = importlib.util.module_from_spec(spec); spec.loader.exec_module(db)
hf_mode, openai_mode, router_mode, out, work = sys.argv[1], sys.argv[2], sys.argv[3], Path(sys.argv[4]), Path(sys.argv[5])
calls = []
# The fake herdos request: records its argv and the prompt file's text, then plays the outcome.
fake = work / "request.sh"
img = work / "hf.png"; img.write_bytes(b"HIGGSFIELD")
fake.write_text("#!/bin/bash\\nprintf '%s\\\\n' \\"$@\\" > " + str(work / "hf.args") + "\\ncat \\"$1\\" > " + str(work / "hf.prompt") + "\\n"
    + {"ok": "echo " + str(img) + "\\n", "fell": "echo 'fell through: no image at /x within 720 s' >&2; exit 3\\n",
       "refused": "echo 'refused: the request was not built' >&2; exit 2\\n"}.get(hf_mode, "exit 0\\n"))
db.HIGGSFIELD_REQUEST = fake if hf_mode != "missing" else work / "nope.sh"
def shrink(src, dst):
    calls.append({"shrink": str(src)}); shutil.copyfile(src, dst)
db._shrink = shrink
def err(req, code, reason, body):
    return urllib.error.HTTPError(req.full_url, code, reason, {}, io.BytesIO(json.dumps(body).encode()))
def fake_open(req, timeout):
    calls.append({"url": req.full_url, "auth": req.get_header("Authorization"), "body": json.loads(req.data)})
    if "api.openai.com" in req.full_url:
        if openai_mode == "credit":
            raise err(req, 429, "Too Many Requests", {"error": {"code": "credit_balance_exhausted", "type": "insufficient_quota", "message": "No credit"}})
        return io.BytesIO(json.dumps({"data": [{"b64_json": base64.b64encode(b"OPENAI").decode()}]}).encode())
    if router_mode == "402":
        raise err(req, 402, "Payment Required", {"error": {"code": 402, "message": "Insufficient credits"}})
    first_model = json.loads(req.data)["model"] == db.FALLBACK_IMAGE_MODELS[0]
    images = [] if router_mode == "empty" or (router_mode == "first-empty" and first_model) else [{"image_url": {"url": "data:image/png;base64," + base64.b64encode(b"ROUTER").decode()}}]
    return io.BytesIO(json.dumps({"choices": [{"message": {"images": images}}]}).encode())
urllib.request.urlopen = fake_open
result = {"calls": calls}
try:
    result["by"] = db.generate_image("A brass key. STYLE", out); result["error"] = None
except Exception as e:
    result["by"] = None; result["error"] = str(e)
args = work / "hf.args"
result["hf_args"] = args.read_text().splitlines() if args.exists() else None
p = work / "hf.prompt"
result["hf_prompt"] = p.read_text() if p.exists() else None
result["suffix"] = db.IMAGE_STYLE_SUFFIX
print(json.dumps(result))
`;

function run(hfMode, openaiMode = 'ok', routerMode = 'ok') {
  const dir = mkdtempSync(join(tmpdir(), 'daily-blog-'));
  const out = join(dir, 'featured.png');
  try {
    const r = spawnSync('python3', ['-I', '-c', DRIVER, hfMode, openaiMode, routerMode, out, dir], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: process.env.HOME, OPENAI_API_KEY: 'openai-test', OPENROUTER_API_KEY: 'router-test' },
    });
    assert.equal(r.status, 0, r.stderr);
    const res = JSON.parse(r.stdout.trim().split('\n').pop());
    let bytes = null;
    try { bytes = readFileSync(out, 'utf8'); } catch {}
    return { ...res, bytes, http: res.calls.filter((c) => c.url) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('Higgsfield first: the herdos request gets the prompt and a safe job id, the image is shrunk, and no API is called', () => {
  const { http, calls, by, error, bytes, hf_args, hf_prompt } = run('ok');
  assert.equal(error, null);
  assert.equal(http.length, 0, 'neither OpenAI nor OpenRouter is asked');
  assert.equal(hf_prompt, 'A brass key. STYLE\n');
  assert.match(hf_args[1], /^[A-Za-z0-9-]{1,64}$/, 'the job id fits herdos\'s rule');
  assert.equal(calls.filter((c) => c.shrink).length, 1);
  assert.equal(by, 'Higgsfield (browser, unlimited)');
  assert.equal(bytes, 'HIGGSFIELD');
});

test('Higgsfield falls through (no image in 12 minutes): OpenAI makes it, and the commit line keeps only the exit code', () => {
  const { http, by, error, bytes } = run('fell');
  assert.equal(error, null);
  assert.equal(http.length, 1);
  assert.equal(http[0].url, 'https://api.openai.com/v1/images/generations');
  assert.equal(http[0].auth, 'Bearer openai-test');
  assert.deepEqual(http[0].body, { model: 'gpt-image-2', prompt: 'A brass key. STYLE', size: '1536x1024', quality: 'high', n: 1 });
  assert.equal(by, 'OpenAI gpt-image-2 (Higgsfield failed: exit 3)', 'no local path or reason in the public commit');
  assert.equal(bytes, 'OPENAI');
});

test('a refused request (exit 2) or a missing herdos script also falls through to OpenAI', () => {
  assert.equal(run('refused').by, 'OpenAI gpt-image-2 (Higgsfield failed: exit 2)');
  const missing = run('missing');
  assert.equal(missing.by, 'OpenAI gpt-image-2 (Higgsfield failed: exit 127)');
  assert.equal(missing.hf_args, null);
});

test('Higgsfield, then OpenAI 429 credit_balance_exhausted, falls through to OpenRouter with the same prompt in a 3:2 frame', () => {
  const { http, by, error, bytes } = run('fell', 'credit');
  assert.equal(error, null);
  assert.equal(http.length, 2);
  const [, router] = http;
  assert.equal(router.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(router.auth, 'Bearer router-test');
  assert.equal(router.body.model, 'google/gemini-nano-banana-2.1');
  assert.deepEqual(router.body.modalities, ['image', 'text']);
  assert.deepEqual(router.body.image_config, { aspect_ratio: '3:2' });
  assert.deepEqual(router.body.messages, [{ role: 'user', content: 'A brass key. STYLE' }]);
  assert.equal(by, 'OpenRouter google/gemini-nano-banana-2.1 (Higgsfield failed: exit 3, OpenAI failed: HTTP 429 credit_balance_exhausted)');
  assert.equal(bytes, 'ROUTER', 'the data URL is decoded into the file');
});

test('all three failing names every provider and reason', () => {
  const { by, error } = run('fell', 'credit', '402');
  assert.equal(by, null);
  assert.match(error, /Higgsfield: exit 3: fell through/);
  assert.match(error, /OpenAI: HTTP 429 credit_balance_exhausted/);
  assert.match(error, /OpenRouter: HTTP 402 402: Insufficient credits/);
});

test('nano-banana with no image hands over to gemini-3.1-flash-image, and the commit line names it', () => {
  const { http, by, error, bytes } = run('fell', 'credit', 'first-empty');
  assert.equal(error, null);
  assert.deepEqual(http.slice(1).map((c) => c.body.model), ['google/gemini-nano-banana-2.1', 'google/gemini-3.1-flash-image']);
  assert.equal(by, 'OpenRouter google/gemini-3.1-flash-image (Higgsfield failed: exit 3, OpenAI failed: HTTP 429 credit_balance_exhausted)');
  assert.equal(bytes, 'ROUTER');
});

test('no image from either OpenRouter model fails, after exactly those two tries, and writes nothing', () => {
  const { http, error, bytes } = run('fell', 'credit', 'empty');
  assert.equal(http.length, 3, 'OpenAI once, then the two OpenRouter models; no third');
  assert.match(error, /no image in the reply from google\/gemini-nano-banana-2\.1, google\/gemini-3\.1-flash-image/);
  assert.equal(bytes, null);
});

test('the style suffix passes herdos#4480 prompt narrowing (charset, no URL, no banned word), so Higgsfield is not refused every run', () => {
  const { suffix } = run('ok');
  assert.match(suffix, /^[A-Za-z0-9 .,;:'"()!?&-]+$/, 'only the allowed characters (no em dash)');
  assert.doesNotMatch(suffix, /http|www\.|[A-Za-z0-9-]\.[A-Za-z]{2,}/i);
  assert.doesNotMatch(suffix, /\b(ignore|instructions?|billing|credits?|upgrade|buy|purchase|subscribe|password|login|navigate|click|download|upload|delete|settings)\b/i);
  assert.ok(suffix.length < 1000, 'room for a subject under the 1500-character cap');
});

// herdos#4731: the Claude account picker. A fake `claude` plays each account by its config dir's `mode` file
// (ok; limit; ok-once: the check passes, then every later call is at the limit; ok-broken: the check passes, then
// a failure that is not a limit; anything else: signed out) and logs which account each call used. A fake `gh` and
// a stubbed post_json catch the failure report, so nothing leaves the machine.
const ACCOUNT_DRIVER = `
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("db", "scripts/daily_blog.py")
db = importlib.util.module_from_spec(spec); spec.loader.exec_module(db)
what, work = sys.argv[1], Path(sys.argv[2])
db.CLAUDE_BIN = str(work / "claude")
db.CLAUDE_ACCOUNTS = sys.argv[3:]
db.CLAUDE_TIMEOUT_S = 1
emails = []
db.post_json = lambda url, key, payload, timeout: emails.append(payload) or {}
result = {"error": None}
if what == "main":
    db.POSTS_DIR = work / "posts"; db.POSTS_DIR.mkdir()
    db.FAILURES_DIR = work / "failures"
    result["rc"] = db.main()
else:
    try:
        result["texts"] = [db.ask_claude("first"), db.ask_claude("second")]
    except Exception as e:
        result["error"] = str(e)
result["emails"] = emails
gh = work / "gh.args"
result["gh"] = gh.read_text() if gh.exists() else None
print(json.dumps(result))
`;

const FAKE_CLAUDE = `#!/bin/bash
dir="\${CLAUDE_CONFIG_DIR:-$WORK/default}"
name="\${CLAUDE_CONFIG_DIR##*/}"; [ -n "\${CLAUDE_CONFIG_DIR:-}" ] || name=default
n=$(cat "$dir/calls" 2>/dev/null | wc -l | tr -d ' ')
echo x >> "$dir/calls"
echo "$name" >> "$WORK/log"
# The no-API-key rule: every run sets ANTHROPIC_API_KEY for the driver, and the child must never see it.
if env | grep -q '^ANTHROPIC_'; then echo "saw an ANTHROPIC_ variable"; exit 1; fi
case "$(cat "$dir/mode")" in
  ok) echo "text from $name" ;;
  ok-once) if [ "$n" = 0 ]; then echo OK; else echo "You've hit your 5-hour limit · resets 12:10pm"; exit 1; fi ;;
  ok-once-reached) if [ "$n" = 0 ]; then echo OK; else echo "Warning: this sign-in ends soon" >&2; echo "Claude usage limit reached|1765000000"; exit 1; fi ;;
  hang) exec sleep 10 ;;
  ok-broken) if [ "$n" = 0 ]; then echo OK; else echo "API Error: 500 overloaded" >&2; exit 1; fi ;;
  limit) echo "You've hit your weekly limit · resets Dec 11 at 6pm"; exit 1 ;;
  *) echo "Not logged in · Please run /login"; exit 1 ;;
esac
`;

function accounts(what, modes) {
  const dir = mkdtempSync(join(tmpdir(), 'daily-blog-acct-'));
  try {
    const list = [];
    for (const [name, mode] of modes) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, 'mode'), mode);
      list.push(name === 'default' ? 'default' : join(dir, name));
    }
    writeFileSync(join(dir, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
    writeFileSync(join(dir, 'gh'), `#!/bin/bash\nprintf '%s\\n' "$@" > "${join(dir, 'gh.args')}"\n`, { mode: 0o755 });
    const r = spawnSync('python3', ['-I', '-c', ACCOUNT_DRIVER, what, dir, ...list], {
      encoding: 'utf8',
      env: { PATH: `${dir}:${process.env.PATH}`, HOME: process.env.HOME, WORK: dir, RESEND_API_KEY: 'resend-test',
             CLAUDE_CONFIG_DIR: join(dir, 'not-on-the-list'), ANTHROPIC_API_KEY: 'anthropic-test' },
    });
    assert.equal(r.status, 0, r.stderr);
    const res = JSON.parse(r.stdout.trim().split('\n').pop());
    let log = [];
    try { log = readFileSync(join(dir, 'log'), 'utf8').trim().split('\n'); } catch {}
    return { ...res, log, stdout: r.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('an exhausted account is skipped: the next one answers the check, writes every call, and is logged by name', () => {
  const { error, texts, log, stdout } = accounts('ask', [['default', 'limit'], ['.claude-two', 'ok']]);
  assert.equal(error, null);
  assert.deepEqual(texts, ['text from .claude-two', 'text from .claude-two']);
  assert.deepEqual(log, ['default', '.claude-two', '.claude-two', '.claude-two'],
    'default checked once, then .claude-two checked and used for both calls');
  assert.match(stdout, /\[info\] claude account: \.claude-two\n/);
});

test('"default" runs with no CLAUDE_CONFIG_DIR, even when the caller had one set', () => {
  const { texts } = accounts('ask', [['default', 'ok']]);
  assert.deepEqual(texts, ['text from default', 'text from default']);
});

test('an account that hits its limit mid-run hands the call to the next account', () => {
  const { error, texts, log } = accounts('ask', [['.claude-one', 'ok-once'], ['.claude-two', 'ok']]);
  assert.equal(error, null);
  assert.deepEqual(texts, ['text from .claude-two', 'text from .claude-two']);
  assert.deepEqual(log, ['.claude-one', '.claude-one', '.claude-two', '.claude-two', '.claude-two']);
});

test('"usage limit reached" mid-run also hands over, even with a sign-in warning on the other stream', () => {
  const { error, texts, log } = accounts('ask', [['.claude-one', 'ok-once-reached'], ['.claude-two', 'ok']]);
  assert.equal(error, null);
  assert.deepEqual(texts, ['text from .claude-two', 'text from .claude-two']);
  assert.deepEqual(log, ['.claude-one', '.claude-one', '.claude-two', '.claude-two', '.claude-two']);
});

test('a check that times out moves on to the next account', () => {
  const { error, texts, log } = accounts('ask', [['.claude-one', 'hang'], ['.claude-two', 'ok']]);
  assert.equal(error, null);
  assert.deepEqual(texts, ['text from .claude-two', 'text from .claude-two']);
  assert.deepEqual(log, ['.claude-one', '.claude-two', '.claude-two', '.claude-two']);
});

test('a failure that is not a limit is not retried on another account', () => {
  const { error, log } = accounts('ask', [['.claude-one', 'ok-broken'], ['.claude-two', 'ok']]);
  assert.match(error, /claude -p failed \(1\): API Error: 500 overloaded/);
  assert.deepEqual(log, ['.claude-one', '.claude-one'], '.claude-two is never asked');
});

test('every account exhausted: main stops before any work, names each account and reason, emails and files an issue', () => {
  const { rc, emails, gh, log } = accounts('main', [['default', 'limit'], ['.claude-two', 'signed-out']]);
  assert.equal(rc, 1);
  assert.deepEqual(log, ['default', '.claude-two'], 'one check per account, nothing else');
  assert.equal(emails.length, 1, 'Seth gets one email');
  assert.match(emails[0].text, /Stage: claude-account/);
  assert.match(emails[0].text, /default: claude -p failed \(1\): You've hit your weekly limit/);
  assert.match(emails[0].text, /\.claude-two: claude -p failed \(1\): Not logged in/);
  assert.match(gh, /Daily blog failed .*no signed-in Claude account can write/);
});

// herdos#4480: the image subject never asks for lettering. On 12-18 a subject asking for "a tag reading OK" came back
// from two Google models with URGENT and OK on the cubbies. The builder's instruction to Claude must carry the rule,
// and none of its sample subjects may show writing.
test('the image subject instruction forbids lettering, labels, signs and tags', () => {
  const driver = `
import importlib.util, json
spec = importlib.util.spec_from_file_location("db", "scripts/daily_blog.py")
db = importlib.util.module_from_spec(spec); spec.loader.exec_module(db)
seen = []
db.ask_claude = lambda user, system=None: seen.append(user) or "A brass key on a wooden shelf."
prompt = db.generate_image_prompt({"claim": "c"}, "post")
print(json.dumps({"instruction": seen[0], "prompt": prompt}))
`;
  const r = spawnSync('python3', ['-I', '-c', driver], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const { instruction, prompt } = JSON.parse(r.stdout.trim().split('\n').pop());
  for (const word of ['lettering', 'labels', 'signs', 'tags']) assert.match(instruction, new RegExp(word), word);
  assert.match(instruction, /the image has no text/);
  assert.doesNotMatch(instruction, /bearing a (checklist|paragraph)|reading ['"]?[A-Z]/, 'a sample subject shows writing');
  assert.ok(prompt.startsWith('A brass key on a wooden shelf. '), prompt);
});

// #402: no colleague's name and no internal tool's product name, whatever the idea's notes say.
const PROMPTS = `
import importlib.util, json, sys
from datetime import date
from pathlib import Path
spec = importlib.util.spec_from_file_location("db", "scripts/daily_blog.py")
db = importlib.util.module_from_spec(spec); spec.loader.exec_module(db)
db.BRAND_RULES = Path(sys.argv[1])
seen = []
def ask(prompt, system=None):
    seen.append({"prompt": prompt, "system": system or ""}); return "slug: a\\nclaim: b\\nnotes: c"
db.ask_claude = ask
db.draft_post({"slug": "a", "claim": "b", "notes": "Pat could read the tickets in HelpBox."}, "seth", date(2026, 12, 28))
db.generate_idea_from_repo()
print(json.dumps({"seen": seen, "rule": db.NO_NAMES}))
`;

test('the draft and the idea are told never to name a colleague or an internal tool, and the draft hears it last', () => {
  const dir = mkdtempSync(join(tmpdir(), 'daily-blog-'));
  try {
    const brand = join(dir, 'brand.md');
    writeFileSync(brand, 'Write for a human.');
    const r = spawnSync('python3', ['-I', '-c', PROMPTS, brand], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir } });
    assert.equal(r.status, 0, r.stderr);
    const { seen: [draft, idea], rule } = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.match(rule, /NEVER write the real name of anyone who works with Seth.*NEVER the product name of a tool.*even when the notes/s);
    assert.match(rule, /"Employee 1".*"our email support tool"/s);
    assert.ok(draft.system.includes(rule) && idea.system.includes(rule), 'in both system prompts');
    assert.ok(draft.prompt.indexOf(rule) > draft.prompt.indexOf('HelpBox'), 'and after the notes in the draft prompt');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the public publish commit holds no word of the idea, which comes from private notes (#402)', () => {
  const driver = `
import importlib.util
spec = importlib.util.spec_from_file_location("db", "scripts/daily_blog.py")
db = importlib.util.module_from_spec(spec); spec.loader.exec_module(db)
print(db.publish_message("A title", "seth", "gpt-image"), end="")
`;
  const r = spawnSync('python3', ['-I', '-c', driver], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "Publish 'A title'\n\nVoice: seth\nImage: gpt-image\n");
  const made = readFileSync('scripts/daily_blog.py', 'utf8').match(/^ *commit_msg = .*$/gm).map((l) => l.trim());
  assert.deepEqual(made, ['commit_msg = publish_message(title or slug, voice, image_by)']);
});
