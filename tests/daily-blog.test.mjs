// The daily blog's featured image (scripts/daily_blog.py, #347, #349): Higgsfield in the browser first (herdos's
// verified request script, stubbed here), then OpenAI, then OpenRouter, each failure falling through in the same run.
// Python runs the real function with urlopen stubbed per host and the herdos request script replaced by a fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
