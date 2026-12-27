// #389: a failed LinkedIn share reports on issue #389 (never #70), reopens it, and sends the lead one channel
// line; a share that works reports nothing. Runs ops/li-share-run.sh from a copy, with python3 and gh stubbed through
// LI_SHARE_PYTHON and LI_SHARE_GH, and the herdos channel script stubbed under HOME, so nothing reaches GitHub, LinkedIn or the channel.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const run = (exit, gh = 0) => {
  const root = mkdtempSync(join(tmpdir(), 'li-share-'));
  try {
    const repo = join(root, 'repo');
    const bin = join(root, 'bin');
    const home = join(root, 'home');
    for (const d of [join(repo, 'ops'), join(repo, 'scripts'), join(repo, 'data'), bin, join(home, 'projects/herdos/ops')]) mkdirSync(d, { recursive: true });
    copyFileSync('ops/li-share-run.sh', join(repo, 'ops/li-share-run.sh'));
    const log = join(root, 'calls.log');
    const stub = (path, body) => { writeFileSync(path, `#!/bin/bash\n${body}\n`); chmodSync(path, 0o755); };
    stub(join(bin, 'python3'), `echo "share run"; exit ${exit}`);
    stub(join(bin, 'gh'), `echo "gh $*" >> "${log}"; exit ${gh}`);
    stub(join(home, 'projects/herdos/ops/channel-append.sh'), `echo "channel $1 | $2 | watchers=$HERDOS_WATCHERS" >> "${log}"`);
    const r = spawnSync('/bin/bash', [join(repo, 'ops/li-share-run.sh')], {
      encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: home, LI_SHARE_PYTHON: join(bin, 'python3'), LI_SHARE_GH: join(bin, 'gh') },
    });
    return { status: r.status, calls: existsSync(log) ? readFileSync(log, 'utf8') : '' };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test('a failed share reports on #389, reopens it, and tells the lead; never on #70', () => {
  const { status, calls } = run(3);
  assert.equal(status, 3, 'the run still exits with the share\'s own code');
  assert.match(calls, /^gh issue comment 389 -R sethshoultes\/sethshoultes\.github\.io --body Scheduled LinkedIn share failed \(exit 3\)/m);
  assert.match(calls, /^gh issue reopen 389 -R sethshoultes\/sethshoultes\.github\.io$/m, 'a closed #389 comes back, so the report is seen');
  assert.doesNotMatch(calls, /issue (comment|reopen) 70\b/);
  assert.match(calls, /^channel seth-li-share \| @lead Seth's daily LinkedIn share failed \(exit 3\) at \S+; details on sethshoultes\/sethshoultes\.github\.io#389\. \| watchers=\S+\/\.local\/share\/herdos$/m);
});

test('when GitHub refuses, the lead is still told and the exit code is the share\'s own', () => {
  const { status, calls } = run(3, 1);
  assert.equal(status, 3);
  assert.match(calls, /^gh issue reopen 389 /m, 'a failed comment does not stop the reopen');
  assert.match(calls, /^channel seth-li-share /m);
});

test('a share that works reports nothing', () => {
  const { status, calls } = run(0);
  assert.equal(status, 0);
  assert.equal(calls, '');
});
