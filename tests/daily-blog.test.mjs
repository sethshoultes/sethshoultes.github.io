// The daily blog's featured image (scripts/daily_blog.py, #347): OpenAI first, and on a credit, limit or provider
// error the same run falls through to OpenRouter. Python runs the real function with urlopen stubbed per host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DRIVER = `
import base64, importlib.util, io, json, sys, urllib.error, urllib.request
from pathlib import Path
spec = importlib.util.spec_from_file_location("db", "scripts/daily_blog.py")
db = importlib.util.module_from_spec(spec); spec.loader.exec_module(db)
openai_mode, router_mode, out = sys.argv[1], sys.argv[2], Path(sys.argv[3])
calls = []
def err(req, code, reason, body):
    return urllib.error.HTTPError(req.full_url, code, reason, {}, io.BytesIO(json.dumps(body).encode()))
def fake(req, timeout):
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
urllib.request.urlopen = fake
result = {"calls": calls}
try:
    result["by"] = db.generate_image("A brass key. STYLE", out); result["error"] = None
except Exception as e:
    result["by"] = None; result["error"] = str(e)
print(json.dumps(result))
`;

function run(openaiMode, routerMode = 'ok') {
  const dir = mkdtempSync(join(tmpdir(), 'daily-blog-'));
  const out = join(dir, 'featured.png');
  try {
    const r = spawnSync('python3', ['-I', '-c', DRIVER, openaiMode, routerMode, out], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: process.env.HOME, OPENAI_API_KEY: 'openai-test', OPENROUTER_API_KEY: 'router-test' },
    });
    assert.equal(r.status, 0, r.stderr);
    const res = JSON.parse(r.stdout.trim().split('\n').pop());
    let bytes = null;
    try { bytes = readFileSync(out, 'utf8'); } catch {}
    return { ...res, bytes };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('OpenAI succeeds: one call, gpt-image-2 at 1536x1024, and OpenRouter is never asked', () => {
  const { calls, by, error, bytes } = run('ok');
  assert.equal(error, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/images/generations');
  assert.equal(calls[0].auth, 'Bearer openai-test');
  assert.deepEqual(calls[0].body, { model: 'gpt-image-2', prompt: 'A brass key. STYLE', size: '1536x1024', quality: 'high', n: 1 });
  assert.equal(by, 'OpenAI gpt-image-2');
  assert.equal(bytes, 'OPENAI');
});

test('OpenAI 429 credit_balance_exhausted falls through to OpenRouter with the same prompt in a 3:2 frame', () => {
  const { calls, by, error, bytes } = run('credit');
  assert.equal(error, null);
  assert.equal(calls.length, 2);
  const [, router] = calls;
  assert.equal(router.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(router.auth, 'Bearer router-test');
  assert.equal(router.body.model, 'google/gemini-nano-banana-2.1');
  assert.deepEqual(router.body.modalities, ['image', 'text']);
  assert.deepEqual(router.body.image_config, { aspect_ratio: '3:2' });
  assert.deepEqual(router.body.messages, [{ role: 'user', content: 'A brass key. STYLE' }]);
  assert.equal(by, 'OpenRouter google/gemini-nano-banana-2.1 (OpenAI failed: HTTP 429 credit_balance_exhausted)',
    'the commit line keeps the code, never the provider message');
  assert.equal(bytes, 'ROUTER', 'the data URL is decoded into the file');
});

test('both failing names both providers and both reasons', () => {
  const { by, error } = run('credit', '402');
  assert.equal(by, null);
  assert.match(error, /OpenAI gpt-image-2: HTTP 429 credit_balance_exhausted/);
  assert.match(error, /OpenRouter: HTTP 402 402: Insufficient credits/);
});

test('nano-banana with no image hands over to gemini-3.1-flash-image, and the commit line names it', () => {
  const { calls, by, error, bytes } = run('credit', 'first-empty');
  assert.equal(error, null);
  assert.deepEqual(calls.slice(1).map((c) => c.body.model), ['google/gemini-nano-banana-2.1', 'google/gemini-3.1-flash-image']);
  assert.equal(by, 'OpenRouter google/gemini-3.1-flash-image (OpenAI failed: HTTP 429 credit_balance_exhausted)');
  assert.equal(bytes, 'ROUTER');
});

test('no image from either OpenRouter model fails, after exactly those two tries, and writes nothing', () => {
  const { calls, error, bytes } = run('credit', 'empty');
  assert.equal(calls.length, 3, 'OpenAI once, then the two OpenRouter models; no third');
  assert.match(error, /no image in the reply from google\/gemini-nano-banana-2\.1, google\/gemini-3\.1-flash-image/);
  assert.equal(bytes, null);
});
