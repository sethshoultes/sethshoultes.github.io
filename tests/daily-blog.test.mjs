// The daily blog's featured-image call (scripts/daily_blog.py, #347): the request OpenRouter gets, the image written
// from its data URL, and the failures that name their cause. Python runs the real function with urlopen stubbed.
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
mode, out = sys.argv[1], Path(sys.argv[2])
seen = {}
def fake(req, timeout):
    seen.update(url=req.full_url, auth=req.get_header("Authorization"), body=json.loads(req.data), timeout=timeout)
    if mode == "402":
        raise urllib.error.HTTPError(req.full_url, 402, "Payment Required", {}, io.BytesIO(b'{"error":{"code":402,"message":"Insufficient credits"}}'))
    reply = {"choices": [{"message": {"images": []}}]} if mode == "empty" else \\
        {"choices": [{"message": {"images": [{"image_url": {"url": "data:image/png;base64," + base64.b64encode(b"PNGBYTES").decode()}}]}}]}
    return io.BytesIO(json.dumps(reply).encode())
urllib.request.urlopen = fake
try:
    db.generate_image("A brass key. STYLE", out); seen["error"] = None
except Exception as e:
    seen["error"] = str(e)
print(json.dumps(seen))
`;

function run(mode) {
  const dir = mkdtempSync(join(tmpdir(), 'daily-blog-'));
  const out = join(dir, 'featured.png');
  try {
    const r = spawnSync('python3', ['-I', '-c', DRIVER, mode, out], {
      encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, OPENROUTER_API_KEY: 'test-key' },
    });
    assert.equal(r.status, 0, r.stderr);
    const seen = JSON.parse(r.stdout.trim().split('\n').pop());
    let bytes = null;
    try { bytes = readFileSync(out, 'utf8'); } catch {}
    return { seen, bytes };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the image request goes to OpenRouter with the prompt, a 3:2 frame and the OpenRouter key', () => {
  const { seen, bytes } = run('ok');
  assert.equal(seen.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(seen.auth, 'Bearer test-key');
  assert.deepEqual(seen.body.modalities, ['image', 'text']);
  assert.deepEqual(seen.body.image_config, { aspect_ratio: '3:2' });
  assert.deepEqual(seen.body.messages, [{ role: 'user', content: 'A brass key. STYLE' }]);
  assert.match(seen.body.model, /image|banana/);
  assert.equal(seen.error, null);
  assert.equal(bytes, 'PNGBYTES', 'the data URL is decoded into the file');
});

test('a reply with no image fails and writes nothing', () => {
  const { seen, bytes } = run('empty');
  assert.match(seen.error, /no image in the reply/);
  assert.equal(bytes, null);
});

test('an HTTP error names its status and code', () => {
  const { seen } = run('402');
  assert.match(seen.error, /^HTTP 402 402: Insufficient credits/);
});
